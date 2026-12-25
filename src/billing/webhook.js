'use strict';

/**
 * Payment-gateway webhook receiver (plain node:http, no framework).
 *
 * Routes:
 *   POST /webhooks/razorpay | /webhooks/stripe |
 *        /webhooks/adyen    | /webhooks/famgateway
 *   GET  /health
 *
 * The raw request body is read untouched (1 MB cap) and handed to
 * gateways.verifyWebhook(id, rawBody, headers) — signature checks
 * must run over the exact bytes the gateway sent, never over
 * re-serialised JSON. rawBody is passed as a UTF-8 string.
 *
 * A verified "paid" event settles the payment through
 * payments.settlePaymentFromGateway(), which credits the wallet
 * exactly once; duplicate deliveries are acknowledged with
 * `alreadyCredited: true` so the gateway stops retrying. Events
 * for unknown orders are also acknowledged (another system may
 * share the gateway account) but never credited.
 *
 * Responses are small JSON objects and never contain secrets,
 * signatures, headers or request bodies. Logs follow the same rule.
 *
 * Author: Its2Pawan
 */

const http = require('node:http');
const payments = require('./payments');

const WEBHOOK_GATEWAYS = new Set(['razorpay', 'stripe', 'adyen', 'famgateway']);
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function log(logger, level, message) {
  try {
    if (!logger) return;
    if (typeof logger === 'function') logger(message);
    else if (typeof logger[level] === 'function') logger[level](message);
    else if (typeof logger.log === 'function') logger.log(message);
  } catch {
    /* logging must never break webhook handling */
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Load ./gateways lazily: this module must stay importable (health
 * checks, tests, partial setups) even before/without a gateway
 * configuration. Returns null when it cannot be loaded.
 */
function loadGateways(logger) {
  try {
    return require('./gateways');
  } catch (err) {
    log(logger, 'error', `webhook: gateways module unavailable (${err.message})`);
    return null;
  }
}

/** Read the full raw body, rejecting anything over the cap. */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining so the socket stays sane
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('Webhook body too large.');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* Request handling                                                   */
/* ------------------------------------------------------------------ */

async function handleWebhook(gatewayId, req, res, { onCredited, logger }) {
  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    if (err && err.code === 'BODY_TOO_LARGE') {
      return sendJson(res, 413, { ok: false, error: 'body_too_large' });
    }
    log(logger, 'error', `webhook ${gatewayId}: failed reading body (${err.message})`);
    return sendJson(res, 400, { ok: false, error: 'invalid_body' });
  }

  const gateways = loadGateways(logger);
  if (!gateways || typeof gateways.verifyWebhook !== 'function') {
    return sendJson(res, 503, { ok: false, error: 'gateway_not_configured' });
  }

  let verdict;
  try {
    verdict = await gateways.verifyWebhook(gatewayId, rawBody, req.headers);
  } catch (err) {
    log(logger, 'warn', `webhook ${gatewayId}: verification error (${err.message})`);
    return sendJson(res, 400, { ok: false, error: 'invalid_payload' });
  }

  if (!verdict || !verdict.valid) {
    log(logger, 'warn', `webhook ${gatewayId}: invalid signature rejected`);
    return sendJson(res, 401, { ok: false, error: 'invalid_signature' });
  }

  const gatewayOrderId = verdict.gatewayOrderId;
  const status = verdict.status;
  if (!gatewayOrderId || !status) {
    // Verified ping / unrelated event type — acknowledge, do nothing.
    return sendJson(res, 200, { ok: true, ignored: true });
  }

  let result;
  try {
    result = payments.settlePaymentFromGateway(
      gatewayId,
      gatewayOrderId,
      status,
      verdict.rawStatus ?? verdict.event ?? status,
    );
  } catch (err) {
    log(logger, 'error', `webhook ${gatewayId}: settle failed (${err.message})`);
    // 500 makes the gateway retry; crediting is idempotent, so a
    // retry after a partial failure is safe.
    return sendJson(res, 500, { ok: false, error: 'settle_failed' });
  }

  if (!result.found) {
    log(logger, 'warn', `webhook ${gatewayId}: unknown order ${gatewayOrderId}, acknowledged`);
    return sendJson(res, 200, { ok: true, ignored: true, unknownOrder: true });
  }

  if (result.credited && typeof onCredited === 'function') {
    try {
      await onCredited(result.payment);
    } catch (err) {
      // Money is already credited; a notification failure must not
      // turn into a gateway retry storm.
      log(logger, 'error', `webhook ${gatewayId}: onCredited failed (${err.message})`);
    }
  }

  log(
    logger,
    'info',
    `webhook ${gatewayId}: order ${gatewayOrderId} status ${result.payment.status}` +
      (result.credited ? ' credited' : result.alreadyCredited ? ' already-credited' : ''),
  );

  return sendJson(res, 200, {
    ok: true,
    credited: Boolean(result.credited),
    alreadyCredited: Boolean(result.alreadyCredited),
    paymentId: result.payment.id,
    status: result.payment.status,
  });
}

function createRequestHandler(options) {
  return (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad_request' });
    }
    // Tolerate a single trailing slash: /webhooks/stripe/
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }

    if (pathname === '/health') {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
      return sendJson(res, 200, { ok: true });
    }

    const match = /^\/webhooks\/([a-z0-9_-]+)$/i.exec(pathname);
    if (match) {
      const gatewayId = match[1].toLowerCase();
      if (!WEBHOOK_GATEWAYS.has(gatewayId)) {
        return sendJson(res, 404, { ok: false, error: 'unknown_gateway' });
      }
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
      handleWebhook(gatewayId, req, res, options).catch((err) => {
        log(options.logger, 'error', `webhook ${gatewayId}: unhandled (${err.message})`);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal_error' });
        else res.end();
      });
      return undefined;
    }

    return sendJson(res, 404, { ok: false, error: 'not_found' });
  };
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                          */
/* ------------------------------------------------------------------ */

/**
 * Start the webhook HTTP server.
 *
 * @param {{port?: number, host?: string,
 *          onCredited?: (payment: object) => void|Promise<void>,
 *          logger?: object|Function}} [options]
 *        No port (undefined/null/'') -> returns null, nothing listens.
 *        Port 0 listens on an ephemeral port (tests).
 * @returns {import('node:http').Server|null}
 */
function startWebhookServer(options = {}) {
  const { port, host, onCredited, logger } = options || {};
  if (port === undefined || port === null || port === '') return null;

  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65535) {
    log(logger, 'error', `webhook: invalid port ${port}, not starting`);
    return null;
  }

  payments.ensurePayments();

  const server = http.createServer(createRequestHandler({ onCredited, logger }));
  server.on('error', (err) => {
    log(logger, 'error', `webhook server error (${err.message})`);
  });
  server.listen(portNumber, host || '0.0.0.0', () => {
    const address = server.address();
    log(
      logger,
      'info',
      `webhook server listening on ${address.address}:${address.port}`,
    );
  });
  return server;
}

/**
 * Stop a server returned by startWebhookServer(). Safe with null.
 *
 * @returns {Promise<void>} Resolves once fully closed.
 */
function stopWebhookServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    server.close(() => resolve());
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    return undefined;
  });
}

module.exports = {
  startWebhookServer,
  stopWebhookServer,
  WEBHOOK_GATEWAYS,
  MAX_BODY_BYTES,
};
