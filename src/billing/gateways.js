'use strict';

/**
 * Payment gateway REST clients — Razorpay, Stripe, Adyen, FamGateway
 * and manual (admin-reviewed) payments.
 *
 * No SDKs: plain HTTPS via the global `fetch` (Node >= 22). A custom
 * fetch can be injected per call via `opts.fetchImpl`, or globally in
 * tests via `_setFetchForTest(fn)` (pass `null` to reset).
 *
 * Configuration is read fresh on every call — first from
 * `config.gateways` (src/config.js) when present, otherwise from
 * `process.env` — so `loadConfig()` and tests can change values
 * without re-requiring this module. Recognised environment variables:
 *
 *   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAY_WEBHOOK_SECRET
 *   STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET
 *   STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL
 *   ADYEN_API_KEY / ADYEN_MERCHANT_ACCOUNT / ADYEN_ENV (test|live)
 *   ADYEN_HMAC_KEY / ADYEN_RETURN_URL
 *   FAMGATEWAY_API_KEY / FAMGATEWAY_WEBHOOK_SECRET
 *   PAYMENT_RETURN_URL   (fallback return/success URL for all gateways)
 *
 * `config.gateways` may use camelCase fields, e.g.
 *   { razorpay: { keyId, keySecret, webhookSecret },
 *     stripe:   { secretKey, webhookSecret, successUrl, cancelUrl },
 *     adyen:    { apiKey, merchantAccount, env, hmacKey, returnUrl },
 *     famgateway: { apiKey, webhookSecret },
 *     paymentReturnUrl }
 * or the flat env-var names above. Secrets are never returned by any
 * exported function and never embedded in error messages.
 *
 * All amounts are integer minor units (paise/cents; for JPY the minor
 * unit is the yen itself), matching the rest of the billing store.
 *
 * Errors are coded: `err.code` is 'GATEWAY_NOT_CONFIGURED' (missing
 * credentials, `err.missing` lists env names) or 'GATEWAY_ERROR'
 * (provider/network/validation failure); `err.status` carries the
 * HTTP status when there is one.
 *
 * Author: Its2Pawan
 */

const crypto = require('node:crypto');

let appConfig = null;
try {
  // Optional: config.gateways may not exist yet; env is the fallback.
  appConfig = require('../config').config || null;
} catch {
  appConfig = null;
}

/* ------------------------------------------------------------------ */
/* Metadata                                                           */
/* ------------------------------------------------------------------ */

const GATEWAY_META = Object.freeze({
  razorpay: Object.freeze({ label: 'Razorpay', currencies: Object.freeze(['INR']) }),
  stripe: Object.freeze({
    label: 'Stripe',
    currencies: Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'JPY']),
  }),
  adyen: Object.freeze({
    label: 'Adyen',
    currencies: Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'JPY']),
  }),
  famgateway: Object.freeze({ label: 'FamGateway', currencies: Object.freeze(['INR']) }),
  manual: Object.freeze({ label: 'Manual', currencies: Object.freeze(['INR']) }),
});

const GATEWAY_IDS = Object.keys(GATEWAY_META);

/* ------------------------------------------------------------------ */
/* Configuration                                                      */
/* ------------------------------------------------------------------ */

/** First non-empty trimmed string among the candidates, else ''. */
function pick(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

/**
 * Read one setting: `config.gateways` (nested camelCase, nested
 * env-name, or flat env-name) wins over `process.env`.
 */
function setting(gatewayId, field, envName) {
  const gateways = (appConfig && appConfig.gateways) || {};
  const nested = gateways[gatewayId] || {};
  return pick(
    nested[field],
    nested[envName],
    gateways[envName],
    process.env[envName],
  );
}

/** Internal per-gateway credentials. Never export/return this. */
function readConfig(id) {
  const paymentReturnUrl = pick(
    appConfig && appConfig.gateways && appConfig.gateways.paymentReturnUrl,
    appConfig && appConfig.gateways && appConfig.gateways.returnUrl,
    appConfig && appConfig.gateways && appConfig.gateways.PAYMENT_RETURN_URL,
    appConfig && appConfig.paymentReturnUrl,
    process.env.PAYMENT_RETURN_URL,
  );

  switch (id) {
    case 'razorpay':
      return {
        keyId: setting(id, 'keyId', 'RAZORPAY_KEY_ID'),
        keySecret: setting(id, 'keySecret', 'RAZORPAY_KEY_SECRET'),
        webhookSecret: setting(id, 'webhookSecret', 'RAZORPAY_WEBHOOK_SECRET'),
        paymentReturnUrl,
      };
    case 'stripe':
      return {
        secretKey: setting(id, 'secretKey', 'STRIPE_SECRET_KEY'),
        webhookSecret: setting(id, 'webhookSecret', 'STRIPE_WEBHOOK_SECRET'),
        successUrl: setting(id, 'successUrl', 'STRIPE_SUCCESS_URL'),
        cancelUrl: setting(id, 'cancelUrl', 'STRIPE_CANCEL_URL'),
        paymentReturnUrl,
      };
    case 'adyen': {
      // config.gateways.adyen.env defaults to 'test', so an explicit
      // ADYEN_ENV must win over that default.
      const env = pick(process.env.ADYEN_ENV, setting(id, 'env', 'ADYEN_ENV')).toLowerCase();
      return {
        apiKey: setting(id, 'apiKey', 'ADYEN_API_KEY'),
        merchantAccount: setting(id, 'merchantAccount', 'ADYEN_MERCHANT_ACCOUNT'),
        env: env === 'live' ? 'live' : 'test',
        hmacKey: setting(id, 'hmacKey', 'ADYEN_HMAC_KEY'),
        returnUrl: setting(id, 'returnUrl', 'ADYEN_RETURN_URL'),
        // Optional: real Adyen live hosts are merchant-prefixed, see adyenBaseUrl().
        livePrefix: setting(id, 'livePrefix', 'ADYEN_LIVE_PREFIX'),
        paymentReturnUrl,
      };
    }
    case 'famgateway':
      return {
        apiKey: setting(id, 'apiKey', 'FAMGATEWAY_API_KEY'),
        webhookSecret: setting(id, 'webhookSecret', 'FAMGATEWAY_WEBHOOK_SECRET'),
        paymentReturnUrl,
      };
    default:
      return { paymentReturnUrl };
  }
}

/**
 * Env names still needed before the gateway can create payments.
 * Webhook secrets are deliberately not required here: payments work
 * without them, only webhook verification needs them.
 */
function missingEnv(id, cfg) {
  switch (id) {
    case 'razorpay': {
      const missing = [];
      if (!cfg.keyId) missing.push('RAZORPAY_KEY_ID');
      if (!cfg.keySecret) missing.push('RAZORPAY_KEY_SECRET');
      return missing;
    }
    case 'stripe': {
      const missing = [];
      if (!cfg.secretKey) missing.push('STRIPE_SECRET_KEY');
      // Stripe Checkout requires a success_url; PAYMENT_RETURN_URL counts.
      if (!cfg.successUrl && !cfg.paymentReturnUrl) missing.push('STRIPE_SUCCESS_URL');
      return missing;
    }
    case 'adyen': {
      const missing = [];
      if (!cfg.apiKey) missing.push('ADYEN_API_KEY');
      if (!cfg.merchantAccount) missing.push('ADYEN_MERCHANT_ACCOUNT');
      if (!cfg.returnUrl && !cfg.paymentReturnUrl) missing.push('ADYEN_RETURN_URL');
      return missing;
    }
    case 'famgateway':
      return cfg.apiKey ? [] : ['FAMGATEWAY_API_KEY'];
    default:
      return [];
  }
}

/** Status of every gateway. Booleans and env names only — no secrets. */
function gatewayStatus() {
  return GATEWAY_IDS.map((id) => {
    const missing = id === 'manual' ? [] : missingEnv(id, readConfig(id));
    const configured = missing.length === 0;
    return {
      id,
      label: GATEWAY_META[id].label,
      configured,
      enabled: configured,
      currencies: [...GATEWAY_META[id].currencies],
      missing,
    };
  });
}

/** Ids of gateways ready to take payments. `manual` is always on. */
function enabledGateways() {
  return gatewayStatus()
    .filter((entry) => entry.enabled)
    .map((entry) => entry.id);
}

function isGatewayEnabled(id) {
  if (!GATEWAY_META[id]) return false;
  if (id === 'manual') return true;
  return missingEnv(id, readConfig(id)).length === 0;
}

function gatewaySupportsCurrency(id, code) {
  if (!GATEWAY_META[id] || !code) return false;
  return GATEWAY_META[id].currencies.includes(String(code).trim().toUpperCase());
}

/* ------------------------------------------------------------------ */
/* Errors + HTTP plumbing                                             */
/* ------------------------------------------------------------------ */

function gatewayError(message, { code = 'GATEWAY_ERROR', status = 502, gateway, missing } = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (gateway) err.gateway = gateway;
  if (missing) err.missing = missing;
  return err;
}

function notConfigured(id, missing) {
  return gatewayError(
    `${GATEWAY_META[id].label} is not configured (missing: ${missing.join(', ')})`,
    { code: 'GATEWAY_NOT_CONFIGURED', status: 503, gateway: id, missing },
  );
}

const SECRET_FIELDS = ['keyId', 'keySecret', 'webhookSecret', 'secretKey', 'apiKey', 'hmacKey'];

/** Strip any configured secret value out of a provider/error string. */
function redact(text, cfg) {
  let out = String(text || '');
  for (const field of SECRET_FIELDS) {
    const value = cfg && cfg[field];
    if (typeof value === 'string' && value.length >= 4) {
      out = out.split(value).join('[redacted]');
    }
  }
  return out;
}

let fetchForTest = null;

/** Inject a fetch implementation for tests. Pass null to reset. */
function _setFetchForTest(fn) {
  fetchForTest = typeof fn === 'function' ? fn : null;
}

function resolveFetch(opts) {
  const fn = (opts && opts.fetchImpl) || fetchForTest || globalThis.fetch;
  if (typeof fn !== 'function') {
    throw gatewayError('No fetch implementation available (Node >= 22 required)');
  }
  return fn;
}

/**
 * One JSON HTTP call. Returns the parsed body ({} for empty bodies).
 * Non-2xx and network failures throw coded GATEWAY_ERRORs whose
 * message is provider text with secrets redacted.
 */
async function httpJson(id, cfg, opts, url, { method = 'GET', headers = {}, body } = {}) {
  const fetchImpl = resolveFetch(opts);
  const timeoutMs = opts && opts.timeoutMs !== undefined ? opts.timeoutMs : 20000;
  const init = { method, headers };
  if (body !== undefined) init.body = body;
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    init.signal = AbortSignal.timeout(timeoutMs);
  }

  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (cause) {
    throw gatewayError(
      redact(`${GATEWAY_META[id].label} request failed: ${cause && cause.message}`, cfg),
      { gateway: id, status: 502 },
    );
  }

  let text = '';
  try {
    text = typeof res.text === 'function' ? await res.text() : '';
  } catch {
    text = '';
  }
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { rawText: text };
    }
  }

  const status = res.status || 0;
  const ok = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
  if (!ok) {
    const providerMessage =
      (data && data.error && (data.error.description || data.error.message)) ||
      (data && (data.message || data.detail || data.title)) ||
      text.slice(0, 200) ||
      'unknown error';
    throw gatewayError(
      redact(`${GATEWAY_META[id].label} API error (${status}): ${providerMessage}`, cfg),
      { gateway: id, status: status || 502 },
    );
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* Shared input handling                                              */
/* ------------------------------------------------------------------ */

function assertKnownGateway(id) {
  if (!GATEWAY_META[id]) {
    throw gatewayError(`Unknown payment gateway: ${id}`, { status: 400, gateway: id });
  }
}

function assertConfigured(id, cfg) {
  if (id === 'manual') return;
  const missing = missingEnv(id, cfg);
  if (missing.length > 0) throw notConfigured(id, missing);
}

function normalizeCreateInput(id, input) {
  const amountMinor = Number(input && input.amountMinor);
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw gatewayError('amountMinor must be a positive integer (minor units)', {
      status: 400,
      gateway: id,
    });
  }
  const currency = String((input && input.currency) || 'INR').trim().toUpperCase();
  if (!gatewaySupportsCurrency(id, currency)) {
    throw gatewayError(
      `${GATEWAY_META[id].label} does not support currency ${currency}`,
      { status: 400, gateway: id },
    );
  }
  const customer = (input && input.customer) || {};
  return {
    amountMinor,
    currency,
    reference:
      pick(input && input.reference) ||
      `ref_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    description: pick(input && input.description) || 'Payment',
    customer: {
      name: pick(customer.name),
      email: pick(customer.email),
      phone: pick(customer.phone),
    },
    returnUrl: pick(input && input.returnUrl),
  };
}

/* ------------------------------------------------------------------ */
/* createPayment                                                      */
/* ------------------------------------------------------------------ */

/**
 * Create a hosted payment.
 *
 * @param {string} id gateway id (razorpay|stripe|adyen|famgateway|manual)
 * @param {{amountMinor:number, currency?:string, reference?:string,
 *   description?:string, customer?:{name?:string,email?:string,phone?:string},
 *   returnUrl?:string}} input
 * @param {{fetchImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{gateway:string, gatewayOrderId:string,
 *   paymentUrl:string|null, qrUrl:string|null, status:'pending',
 *   amountMinor:number, currency:string, raw:object}>}
 */
async function createPayment(id, input, opts = {}) {
  assertKnownGateway(id);
  const cfg = readConfig(id);
  assertConfigured(id, cfg);
  const pay = normalizeCreateInput(id, input || {});

  switch (id) {
    case 'manual':
      // No hosted page: the caller shows UPI details and an admin
      // approves. The reference doubles as the gateway order id.
      return {
        gateway: id,
        gatewayOrderId: pay.reference,
        paymentUrl: null,
        qrUrl: null,
        status: 'pending',
        amountMinor: pay.amountMinor,
        currency: pay.currency,
        raw: { manual: true, reference: pay.reference },
      };

    case 'razorpay': {
      const body = {
        amount: pay.amountMinor,
        currency: pay.currency,
        description: pay.description,
        reference_id: pay.reference,
        notify: { sms: false, email: false },
        reminder_enable: false,
      };
      const customer = {};
      if (pay.customer.name) customer.name = pay.customer.name;
      if (pay.customer.email) customer.email = pay.customer.email;
      if (pay.customer.phone) customer.contact = pay.customer.phone;
      if (Object.keys(customer).length > 0) body.customer = customer;
      const callbackUrl = pay.returnUrl || cfg.paymentReturnUrl;
      if (callbackUrl) {
        body.callback_url = callbackUrl;
        body.callback_method = 'get';
      }
      const data = await httpJson(id, cfg, opts, 'https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization:
            'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64'),
        },
        body: JSON.stringify(body),
      });
      return {
        gateway: id,
        gatewayOrderId: data.id,
        paymentUrl: data.short_url || null,
        qrUrl: null,
        status: 'pending',
        amountMinor: pay.amountMinor,
        currency: pay.currency,
        raw: data,
      };
    }

    case 'stripe': {
      const successUrl = pay.returnUrl || cfg.successUrl || cfg.paymentReturnUrl;
      const cancelUrl = cfg.cancelUrl || pay.returnUrl || cfg.paymentReturnUrl || successUrl;
      const form = new URLSearchParams();
      form.set('mode', 'payment');
      form.set('line_items[0][price_data][currency]', pay.currency.toLowerCase());
      form.set('line_items[0][price_data][unit_amount]', String(pay.amountMinor));
      form.set('line_items[0][price_data][product_data][name]', pay.description);
      form.set('line_items[0][quantity]', '1');
      form.set('success_url', successUrl);
      form.set('cancel_url', cancelUrl);
      form.set('client_reference_id', pay.reference);
      form.set('metadata[reference]', pay.reference);
      if (pay.customer.email) form.set('customer_email', pay.customer.email);
      const data = await httpJson(id, cfg, opts, 'https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Bearer ${cfg.secretKey}`,
        },
        body: form.toString(),
      });
      return {
        gateway: id,
        gatewayOrderId: data.id,
        paymentUrl: data.url || null,
        qrUrl: null,
        status: 'pending',
        amountMinor: pay.amountMinor,
        currency: pay.currency,
        raw: data,
      };
    }

    case 'adyen': {
      const body = {
        amount: { value: pay.amountMinor, currency: pay.currency },
        reference: pay.reference,
        merchantAccount: cfg.merchantAccount,
        returnUrl: pay.returnUrl || cfg.returnUrl || cfg.paymentReturnUrl,
        description: pay.description,
      };
      if (pay.customer.email) body.shopperEmail = pay.customer.email;
      const data = await httpJson(id, cfg, opts, `${adyenBaseUrl(cfg)}/paymentLinks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey },
        body: JSON.stringify(body),
      });
      return {
        gateway: id,
        gatewayOrderId: data.id,
        paymentUrl: data.url || null,
        qrUrl: null,
        status: 'pending',
        amountMinor: pay.amountMinor,
        currency: pay.currency,
        raw: data,
      };
    }

    case 'famgateway': {
      // FamGateway takes the amount in major units (rupees), not paise.
      const data = await httpJson(id, cfg, opts, 'https://famgateway.in/api/create-order', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey },
        body: JSON.stringify({
          amount: pay.amountMinor / 100,
          note: pay.description || pay.reference,
          reference: pay.reference,
        }),
      });
      const inner = data.data && typeof data.data === 'object' ? data.data : data;
      const orderId = inner.order_id || inner.orderId || inner.id;
      if (!orderId) {
        throw gatewayError('FamGateway API error: response had no order_id', { gateway: id });
      }
      return {
        gateway: id,
        gatewayOrderId: String(orderId),
        paymentUrl: `https://famgateway.in/pay.php?order_id=${encodeURIComponent(orderId)}`,
        qrUrl: inner.qr_url || inner.qrUrl || inner.qr || null,
        status: 'pending',
        amountMinor: pay.amountMinor,
        currency: pay.currency,
        raw: data,
      };
    }

    default:
      throw gatewayError(`Unknown payment gateway: ${id}`, { status: 400, gateway: id });
  }
}

function adyenBaseUrl(cfg) {
  if (cfg.env !== 'live') return 'https://checkout-test.adyen.com/v71';
  // NOTE: Adyen live Checkout hosts are merchant-specific —
  // https://<prefix>-checkout-live.adyenpayments.com/checkout/v71 —
  // where <prefix> comes from the Adyen Customer Area. Set
  // ADYEN_LIVE_PREFIX to that prefix for real live traffic; without
  // it we fall back to the generic live host below.
  if (cfg.livePrefix) {
    return `https://${cfg.livePrefix}-checkout-live.adyenpayments.com/checkout/v71`;
  }
  return 'https://checkout-live.adyen.com/v71';
}

/* ------------------------------------------------------------------ */
/* checkPayment                                                       */
/* ------------------------------------------------------------------ */

function mapStatus(id, rawStatus, data) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (id === 'stripe') {
    if (s === 'paid' || s === 'no_payment_required') return 'paid';
    if (data && String(data.status).toLowerCase() === 'expired') return 'expired';
    return 'pending';
  }
  if (['paid', 'completed', 'complete', 'success', 'successful', 'succeeded'].includes(s)) {
    return 'paid';
  }
  if (s === 'expired') return 'expired';
  if (['cancelled', 'canceled', 'failed', 'failure', 'refused', 'error'].includes(s)) {
    return 'failed';
  }
  return 'pending'; // created / active / pending / processing / partially_paid / open ...
}

/**
 * Poll a gateway for a payment's current state.
 *
 * @returns {Promise<{status:'paid'|'pending'|'failed'|'expired',
 *   rawStatus:string|null, amountMinor?:number, currency?:string, raw:object}>}
 */
async function checkPayment(id, gatewayOrderId, opts = {}) {
  assertKnownGateway(id);
  const cfg = readConfig(id);
  assertConfigured(id, cfg);
  if (!gatewayOrderId) {
    throw gatewayError('gatewayOrderId is required', { status: 400, gateway: id });
  }
  const encoded = encodeURIComponent(gatewayOrderId);

  switch (id) {
    case 'manual':
      // Manual payments are settled by admin approval, not polling.
      return { status: 'pending', rawStatus: 'manual', raw: { manual: true } };

    case 'razorpay': {
      const data = await httpJson(
        id, cfg, opts,
        `https://api.razorpay.com/v1/payment_links/${encoded}`,
        {
          headers: {
            authorization:
              'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64'),
          },
        },
      );
      return {
        status: mapStatus(id, data.status, data),
        rawStatus: data.status || null,
        amountMinor: typeof data.amount === 'number' ? data.amount : undefined,
        currency: data.currency || undefined,
        raw: data,
      };
    }

    case 'stripe': {
      const data = await httpJson(
        id, cfg, opts,
        `https://api.stripe.com/v1/checkout/sessions/${encoded}`,
        { headers: { authorization: `Bearer ${cfg.secretKey}` } },
      );
      return {
        status: mapStatus(id, data.payment_status, data),
        rawStatus: data.payment_status || data.status || null,
        amountMinor: typeof data.amount_total === 'number' ? data.amount_total : undefined,
        currency: data.currency ? String(data.currency).toUpperCase() : undefined,
        raw: data,
      };
    }

    case 'adyen': {
      const data = await httpJson(
        id, cfg, opts,
        `${adyenBaseUrl(cfg)}/paymentLinks/${encoded}`,
        { headers: { 'x-api-key': cfg.apiKey } },
      );
      return {
        status: mapStatus(id, data.status, data),
        rawStatus: data.status || null,
        amountMinor:
          data.amount && typeof data.amount.value === 'number' ? data.amount.value : undefined,
        currency: (data.amount && data.amount.currency) || undefined,
        raw: data,
      };
    }

    case 'famgateway': {
      const data = await httpJson(
        id, cfg, opts,
        `https://famgateway.in/api/verify-order.php?order_id=${encoded}`,
        { headers: { 'x-api-key': cfg.apiKey } },
      );
      const inner = data.data && typeof data.data === 'object' ? data.data : data;
      const rawStatus = inner.payment_status || inner.status || data.status || null;
      const major = Number(inner.payable_amount ?? inner.amount);
      return {
        status: mapStatus(id, rawStatus, inner),
        rawStatus,
        amountMinor: Number.isFinite(major) && major > 0 ? Math.round(major * 100) : undefined,
        currency: 'INR',
        raw: data,
      };
    }

    default:
      throw gatewayError(`Unknown payment gateway: ${id}`, { status: 400, gateway: id });
  }
}

/* ------------------------------------------------------------------ */
/* verifyWebhook                                                      */
/* ------------------------------------------------------------------ */

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    out[String(key).toLowerCase()] = Array.isArray(value) ? value[0] : value;
  }
  return out;
}

function parseJsonBody(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

function invalidWebhook(reason, extra = {}) {
  return { valid: false, event: null, gatewayOrderId: null, status: null, reason, ...extra };
}

/**
 * Verify a gateway webhook signature and normalise the event.
 * `rawBody` must be the exact request body (Buffer or string) —
 * re-serialised JSON will not verify. Never throws for a bad
 * signature; returns `{ valid: false, reason }` instead.
 *
 * @param {string} id gateway id
 * @param {Buffer|string} rawBody
 * @param {object} headers request headers (any casing)
 * @param {{toleranceSec?:number}} [opts] Stripe timestamp tolerance;
 *   only enforced when provided.
 * @returns {{valid:boolean, event:string|null,
 *   gatewayOrderId:string|null,
 *   status:'paid'|'pending'|'failed'|'expired'|null,
 *   reference?:string, reason?:string}}
 */
function verifyWebhook(id, rawBody, headers, opts = {}) {
  if (!GATEWAY_META[id]) return invalidWebhook(`unknown gateway: ${id}`);
  if (id === 'manual') return invalidWebhook('manual payments have no webhooks');

  const cfg = readConfig(id);
  const rawBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody === undefined || rawBody === null ? '' : String(rawBody), 'utf8');
  const rawText = rawBuffer.toString('utf8');
  const hdrs = normalizeHeaders(headers);

  switch (id) {
    case 'razorpay': {
      if (!cfg.webhookSecret) return invalidWebhook('RAZORPAY_WEBHOOK_SECRET not configured');
      const signature = hdrs['x-razorpay-signature'];
      if (!signature) return invalidWebhook('missing x-razorpay-signature header');
      if (!timingSafeStringEqual(hmacHex(cfg.webhookSecret, rawBuffer), signature)) {
        return invalidWebhook('signature mismatch');
      }
      const payload = parseJsonBody(rawText) || {};
      const event = payload.event || null;
      const linkEntity =
        payload.payload && payload.payload.payment_link && payload.payload.payment_link.entity;
      const orderEntity =
        payload.payload && payload.payload.order && payload.payload.order.entity;
      const paymentEntity =
        payload.payload && payload.payload.payment && payload.payload.payment.entity;
      const gatewayOrderId =
        (linkEntity && linkEntity.id) ||
        (orderEntity && orderEntity.id) ||
        (paymentEntity && paymentEntity.order_id) ||
        null;
      let status = 'pending';
      if (event === 'payment_link.paid' || event === 'order.paid' || event === 'payment.captured') {
        status = 'paid';
      } else if (event === 'payment.failed' || event === 'payment_link.cancelled') {
        status = 'failed';
      } else if (event === 'payment_link.expired') {
        status = 'expired';
      }
      return {
        valid: true,
        event,
        gatewayOrderId,
        status,
        reference: (linkEntity && linkEntity.reference_id) || undefined,
      };
    }

    case 'stripe': {
      if (!cfg.webhookSecret) return invalidWebhook('STRIPE_WEBHOOK_SECRET not configured');
      const header = hdrs['stripe-signature'];
      if (!header) return invalidWebhook('missing stripe-signature header');
      const parts = {};
      for (const piece of String(header).split(',')) {
        const eq = piece.indexOf('=');
        if (eq > 0) parts[piece.slice(0, eq).trim()] = piece.slice(eq + 1).trim();
      }
      if (!parts.t || !parts.v1) return invalidWebhook('malformed stripe-signature header');
      if (opts && opts.toleranceSec > 0) {
        const ageSec = Math.abs(Date.now() / 1000 - Number(parts.t));
        if (!Number.isFinite(ageSec) || ageSec > opts.toleranceSec) {
          return invalidWebhook('timestamp outside tolerance');
        }
      }
      const expected = hmacHex(cfg.webhookSecret, `${parts.t}.${rawText}`);
      if (!timingSafeStringEqual(expected, parts.v1)) {
        return invalidWebhook('signature mismatch');
      }
      const payload = parseJsonBody(rawText) || {};
      const event = payload.type || null;
      const object = (payload.data && payload.data.object) || {};
      let status = 'pending';
      if (event === 'checkout.session.completed') {
        status = object.payment_status === 'paid' ? 'paid' : 'pending';
      } else if (event === 'checkout.session.expired') {
        status = 'expired';
      } else if (event === 'payment_intent.succeeded') {
        status = 'paid';
      } else if (event === 'payment_intent.payment_failed') {
        status = 'failed';
      }
      return {
        valid: true,
        event,
        gatewayOrderId: object.id || null,
        status,
        reference:
          object.client_reference_id ||
          (object.metadata && object.metadata.reference) ||
          undefined,
      };
    }

    case 'adyen': {
      if (!cfg.hmacKey) return invalidWebhook('ADYEN_HMAC_KEY not configured');
      const payload = parseJsonBody(rawText);
      const item =
        payload &&
        Array.isArray(payload.notificationItems) &&
        payload.notificationItems[0] &&
        payload.notificationItems[0].NotificationRequestItem;
      if (!item) return invalidWebhook('malformed Adyen notification');
      const signature =
        item.additionalData && item.additionalData.hmacSignature;
      if (!signature) return invalidWebhook('missing hmacSignature');
      // Adyen signed data: colon-joined fields, with '\' and ':'
      // inside values escaped. The HMAC key is hex-encoded.
      const escape = (value) =>
        String(value === undefined || value === null ? '' : value)
          .replace(/\\/g, '\\\\')
          .replace(/:/g, '\\:');
      const amount = item.amount || {};
      const signedData = [
        item.merchantAccountCode,
        item.pspReference,
        item.merchantReference,
        amount.value,
        amount.currency,
        item.eventCode,
        item.success,
      ]
        .map(escape)
        .join(':');
      let expected;
      try {
        expected = crypto
          .createHmac('sha256', Buffer.from(cfg.hmacKey, 'hex'))
          .update(signedData, 'utf8')
          .digest('base64');
      } catch {
        return invalidWebhook('ADYEN_HMAC_KEY is not valid hex');
      }
      if (!timingSafeStringEqual(expected, signature)) {
        return invalidWebhook('signature mismatch');
      }
      const event = item.eventCode || null;
      let status = 'pending';
      if (event === 'AUTHORISATION') {
        status = String(item.success).toLowerCase() === 'true' ? 'paid' : 'failed';
      } else if (event === 'CANCELLATION' || event === 'CANCEL_OR_REFUND') {
        status = 'failed';
      }
      return {
        valid: true,
        event,
        // Our reference is what we sent as the payment-link reference.
        gatewayOrderId: item.merchantReference || null,
        status,
        reference: item.merchantReference || undefined,
        pspReference: item.pspReference || undefined,
      };
    }

    case 'famgateway': {
      if (!cfg.webhookSecret) {
        return invalidWebhook('FAMGATEWAY_WEBHOOK_SECRET not configured');
      }
      const signature = hdrs['x-famgateway-signature'];
      if (!signature) return invalidWebhook('missing x-famgateway-signature header');
      const digest = crypto.createHmac('sha256', cfg.webhookSecret).update(rawBuffer);
      // Accept hex (expected) or base64 encodings of the same HMAC.
      const hex = digest.digest('hex');
      const base64 = Buffer.from(hex, 'hex').toString('base64');
      if (
        !timingSafeStringEqual(hex, signature) &&
        !timingSafeStringEqual(base64, signature)
      ) {
        return invalidWebhook('signature mismatch');
      }
      const payload = parseJsonBody(rawText) || {};
      const inner = payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const rawStatus = inner.payment_status || inner.status || null;
      return {
        valid: true,
        event: payload.event || rawStatus,
        gatewayOrderId:
          inner.order_id || inner.orderId || inner.id
            ? String(inner.order_id || inner.orderId || inner.id)
            : null,
        status: mapStatus(id, rawStatus, inner),
        reference: inner.reference || undefined,
      };
    }

    default:
      return invalidWebhook(`unknown gateway: ${id}`);
  }
}

module.exports = {
  GATEWAY_META,
  enabledGateways,
  gatewayStatus,
  isGatewayEnabled,
  gatewaySupportsCurrency,
  createPayment,
  checkPayment,
  verifyWebhook,
  _setFetchForTest,
};
