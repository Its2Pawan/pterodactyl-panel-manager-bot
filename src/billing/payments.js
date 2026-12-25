'use strict';

/**
 * Gateway payments — records of money taken by an external payment
 * gateway (Razorpay / Stripe / Adyen / FamGateway) and the one place
 * that turns a confirmed payment into wallet balance.
 *
 * Money rules:
 *   - `amountMinor` is what the gateway charged, in `currency`
 *     minor units (paise/cents).
 *   - `creditMinor` is what the wallet receives, always INR paise
 *     (converted at order-creation time, see ./currency.js). The
 *     wallet itself is INR, so crediting never re-converts.
 *   - A payment credits the wallet exactly once. `creditPaymentOnce`
 *     runs in a single `BEGIN IMMEDIATE` transaction and flips
 *     `credited_at` in the same write, so duplicate webhooks,
 *     webhook + polling races and manual re-checks can never
 *     double-credit. It deliberately does NOT call
 *     store.adjustBalance() — that opens its own transaction and
 *     SQLite has no nested transactions.
 *
 * Statuses: pending -> paid | failed | expired | cancelled.
 * A late "paid" from the gateway still credits from pending, failed
 * or expired (the money was taken; the wallet must get it), but
 * never from refunded. Once credited, the status can never be
 * downgraded by a stray later webhook.
 *
 * Author: Its2Pawan
 */

const store = require('./store');

/* ------------------------------------------------------------------ */
/* Schema                                                             */
/* ------------------------------------------------------------------ */

const PAYMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL,
  gateway          TEXT NOT NULL,
  gateway_order_id TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  currency         TEXT NOT NULL DEFAULT 'INR',
  credit_minor     INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  payment_url      TEXT,
  qr_url           TEXT,
  raw_status       TEXT,
  credited_at      TEXT,
  expires_at       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (gateway, gateway_order_id)
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status, id);
CREATE INDEX IF NOT EXISTS idx_payments_expiry ON payments (status, expires_at);
`;

/** Handles whose schema we already ensured (re-init gets a fresh one). */
const ensuredHandles = new WeakSet();

/**
 * Create the payments table + indexes if missing. Idempotent and
 * safe to call on every startup / before any operation (db.js may
 * also create it; CREATE ... IF NOT EXISTS makes both orders fine).
 *
 * @returns {import('node:sqlite').DatabaseSync} The live handle.
 */
function ensurePayments() {
  const db = store.getDb();
  if (!ensuredHandles.has(db)) {
    db.exec(PAYMENTS_SCHEMA);
    ensuredHandles.add(db);
  }
  return db;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function nowIso() {
  return new Date().toISOString();
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Raw SQLite row -> camelCase plain object (or null). */
function mapRow(row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    const camel = key.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
    out[camel] = typeof value === 'bigint' ? Number(value) : value;
  }
  return out;
}

function toIso(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function requireInt(value, field, { min = null } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || (min !== null && n < min)) {
    throw codedError(
      'INVALID_PAYMENT',
      `${field} must be an integer${min !== null ? ` >= ${min}` : ''} (minor units).`,
    );
  }
  return n;
}

function normalizeGateway(gateway) {
  const id = String(gateway || '').trim().toLowerCase();
  if (!id) throw codedError('INVALID_PAYMENT', 'gateway is required.');
  return id;
}

function normalizeOrderId(gatewayOrderId) {
  const id = String(gatewayOrderId ?? '').trim();
  if (!id) throw codedError('INVALID_PAYMENT', 'gatewayOrderId is required.');
  return id;
}

/** Gateway status spellings -> our status vocabulary. */
const STATUS_ALIASES = {
  paid: 'paid',
  success: 'paid',
  succeeded: 'paid',
  captured: 'paid',
  completed: 'paid',
  complete: 'paid',
  authorized: 'paid',
  authorised: 'paid',
  pending: 'pending',
  created: 'pending',
  processing: 'pending',
  attempted: 'pending',
  failed: 'failed',
  failure: 'failed',
  declined: 'failed',
  error: 'failed',
  expired: 'expired',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  refunded: 'refunded',
  refund: 'refunded',
};

function normalizeStatus(status) {
  const key = String(status || '').trim().toLowerCase();
  return STATUS_ALIASES[key] || key || 'pending';
}

function isPaidStatus(status) {
  return normalizeStatus(status) === 'paid';
}

function clampLimit(limit, fallback) {
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 500);
}

/* ------------------------------------------------------------------ */
/* Records                                                            */
/* ------------------------------------------------------------------ */

/**
 * Record a gateway order we just created. Idempotent on
 * (gateway, gatewayOrderId): a duplicate returns the existing row
 * with `created: false` instead of throwing or overwriting it.
 *
 * @param {{userId: number, gateway: string, gatewayOrderId: string,
 *          amountMinor: number, currency?: string,
 *          creditMinor?: number, paymentUrl?: string,
 *          qrUrl?: string, expiresAt?: string|Date}} data
 *          creditMinor defaults to amountMinor (INR payments).
 * @returns {{payment: object, created: boolean}}
 */
function createPaymentRecord(data = {}) {
  const db = ensurePayments();
  const userId = requireInt(data.userId, 'userId', { min: 1 });
  const gateway = normalizeGateway(data.gateway);
  const gatewayOrderId = normalizeOrderId(data.gatewayOrderId);
  const amountMinor = requireInt(data.amountMinor, 'amountMinor', { min: 0 });
  const creditMinor =
    data.creditMinor === undefined || data.creditMinor === null
      ? amountMinor
      : requireInt(data.creditMinor, 'creditMinor', { min: 0 });
  const currency = String(data.currency || 'INR').trim().toUpperCase() || 'INR';
  const now = nowIso();

  const info = db
    .prepare(
      `INSERT OR IGNORE INTO payments
         (user_id, gateway, gateway_order_id, amount_minor, currency,
          credit_minor, status, payment_url, qr_url, raw_status,
          credited_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, ?, ?)`,
    )
    .run(
      userId,
      gateway,
      gatewayOrderId,
      amountMinor,
      currency,
      creditMinor,
      data.paymentUrl ?? null,
      data.qrUrl ?? null,
      toIso(data.expiresAt),
      now,
      now,
    );

  return {
    payment: getPaymentByGatewayOrder(gateway, gatewayOrderId),
    created: Number(info.changes) === 1,
  };
}

/** Payment by local id, or null. */
function getPayment(id) {
  const db = ensurePayments();
  return mapRow(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));
}

/** Payment by gateway + gateway order id, or null. */
function getPaymentByGatewayOrder(gateway, gatewayOrderId) {
  const db = ensurePayments();
  return mapRow(
    db
      .prepare('SELECT * FROM payments WHERE gateway = ? AND gateway_order_id = ?')
      .get(normalizeGateway(gateway), normalizeOrderId(gatewayOrderId)),
  );
}

/** A user's payments, newest first. */
function listPayments(userId, limit = 50) {
  const db = ensurePayments();
  return db
    .prepare('SELECT * FROM payments WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, clampLimit(limit, 50))
    .map(mapRow);
}

/** Pending payments, oldest first (polling / reconciliation order). */
function listPendingPayments(limit = 100) {
  const db = ensurePayments();
  return db
    .prepare("SELECT * FROM payments WHERE status = 'pending' ORDER BY id ASC LIMIT ?")
    .all(clampLimit(limit, 100))
    .map(mapRow);
}

/**
 * Update a payment's status (and the gateway's raw status string).
 * A credited payment is never downgraded: only `rawStatus` is
 * refreshed. Setting status 'paid' credits the wallet (via
 * creditPaymentOnce) instead of leaving a paid-but-uncredited row.
 *
 * @returns {object|null} The fresh payment row, or null if missing.
 */
function updatePaymentStatus(id, status, rawStatus) {
  const db = ensurePayments();
  const payment = getPayment(id);
  if (!payment) return null;

  const next = normalizeStatus(status);
  if (next === 'paid') {
    return creditPaymentOnce(payment.id, { rawStatus }).payment;
  }

  if (payment.creditedAt || payment.status === 'paid') {
    db.prepare(
      'UPDATE payments SET raw_status = COALESCE(?, raw_status), updated_at = ? WHERE id = ?',
    ).run(rawStatus ?? null, nowIso(), payment.id);
    return getPayment(payment.id);
  }

  db.prepare(
    'UPDATE payments SET status = ?, raw_status = COALESCE(?, raw_status), updated_at = ? WHERE id = ?',
  ).run(next, rawStatus ?? null, nowIso(), payment.id);
  return getPayment(payment.id);
}

/**
 * Mark pending payments past their expiry as expired.
 * A paid webhook arriving afterwards still credits (see header).
 *
 * @param {string|Date} [now] Defaults to the current time.
 * @returns {number} How many payments were expired.
 */
function expireOldPayments(now) {
  const db = ensurePayments();
  const info = db
    .prepare(
      `UPDATE payments SET status = 'expired', updated_at = ?
        WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`,
    )
    .run(nowIso(), toIso(now) || nowIso());
  return Number(info.changes);
}

/* ------------------------------------------------------------------ */
/* Crediting                                                          */
/* ------------------------------------------------------------------ */

/** Resolve an id / 'payment:<id>' / {gateway, gatewayOrderId} ref. */
function resolvePayment(db, ref) {
  if (ref && typeof ref === 'object') {
    if (ref.id !== undefined && ref.id !== null) return getPayment(ref.id);
    return getPaymentByGatewayOrder(ref.gateway, ref.gatewayOrderId);
  }
  const text = String(ref ?? '').trim();
  const match = /^payment:(\d+)$/.exec(text);
  return getPayment(match ? Number(match[1]) : ref);
}

function tableExists(db, name) {
  return Boolean(
    db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  );
}

/**
 * Insert a paid invoice for a credited top-up, if the invoices
 * table exists. Amount is creditMinor (INR paise) so revenue sums
 * stay in wallet currency even for foreign-currency payments.
 * Only columns that actually exist are written.
 *
 * @returns {number|null} Invoice id, or null without the table.
 */
function insertPaidInvoice(db, payment, now) {
  if (!tableExists(db, 'invoices')) return null;
  const columns = new Set(
    db.prepare('PRAGMA table_info(invoices)').all().map((row) => row.name),
  );
  const values = {
    user_id: payment.userId,
    order_id: null,
    amount_minor: payment.creditMinor,
    status: 'paid',
    created_at: now,
    paid_at: now,
  };
  const cols = Object.keys(values).filter((col) => columns.has(col));
  if (cols.length === 0) return null;
  const info = db
    .prepare(
      `INSERT INTO invoices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    )
    .run(...cols.map((col) => values[col]));
  return Number(info.lastInsertRowid);
}

/**
 * Credit a payment to its user's wallet — exactly once, atomically.
 *
 * One BEGIN IMMEDIATE transaction: claim the payment (flip status to
 * paid + set credited_at, only while credited_at IS NULL), add
 * creditMinor (INR paise) to the wallet, write the 'gateway_topup'
 * transaction row (ref `payment:<id>`) and a paid invoice.
 *
 * Duplicate calls (second webhook, poll after webhook, ...) return
 * `{ credited: false, alreadyCredited: true, payment }` and never
 * touch the balance again. A refunded payment is not credited.
 *
 * @param {number|string|{id?: number, gateway?: string,
 *          gatewayOrderId?: string}} paymentIdOrRef
 * @param {{rawStatus?: string}} [options]
 * @returns {{credited: boolean, alreadyCredited?: boolean,
 *            payment: object, balanceMinor: number|null,
 *            invoiceId: number|null}}
 * @throws err.code === 'PAYMENT_NOT_FOUND' for an unknown payment.
 */
function creditPaymentOnce(paymentIdOrRef, options = {}) {
  const db = ensurePayments();
  const rawStatus = options ? options.rawStatus : undefined;

  db.exec('BEGIN IMMEDIATE');
  try {
    const payment = resolvePayment(db, paymentIdOrRef);
    if (!payment) {
      throw codedError('PAYMENT_NOT_FOUND', 'Payment not found.');
    }

    const walletOf = () =>
      mapRow(db.prepare('SELECT * FROM wallets WHERE user_id = ?').get(payment.userId));

    if (payment.creditedAt) {
      const wallet = walletOf();
      db.exec('COMMIT');
      return {
        credited: false,
        alreadyCredited: true,
        payment,
        balanceMinor: wallet ? wallet.balanceMinor : null,
        invoiceId: null,
      };
    }

    if (payment.status === 'refunded') {
      db.exec('COMMIT');
      return {
        credited: false,
        alreadyCredited: false,
        payment,
        balanceMinor: null,
        invoiceId: null,
      };
    }

    const now = nowIso();
    const claim = db
      .prepare(
        `UPDATE payments
            SET status = 'paid', credited_at = ?,
                raw_status = COALESCE(?, raw_status), updated_at = ?
          WHERE id = ? AND credited_at IS NULL`,
      )
      .run(now, rawStatus ?? null, now, payment.id);

    if (Number(claim.changes) !== 1) {
      // Lost a race with another credit of the same payment.
      const fresh = getPayment(payment.id);
      const wallet = walletOf();
      db.exec('COMMIT');
      return {
        credited: false,
        alreadyCredited: true,
        payment: fresh,
        balanceMinor: wallet ? wallet.balanceMinor : null,
        invoiceId: null,
      };
    }

    db.prepare(
      "INSERT OR IGNORE INTO wallets (user_id, balance_minor, currency) VALUES (?, 0, 'INR')",
    ).run(payment.userId);
    db.prepare(
      'UPDATE wallets SET balance_minor = balance_minor + ? WHERE user_id = ?',
    ).run(payment.creditMinor, payment.userId);
    const balanceMinor = walletOf().balanceMinor;

    db.prepare(
      `INSERT INTO transactions
         (user_id, amount_minor, balance_after, type, description, ref, created_at)
       VALUES (?, ?, ?, 'gateway_topup', ?, ?, ?)`,
    ).run(
      payment.userId,
      payment.creditMinor,
      balanceMinor,
      `Gateway top-up via ${payment.gateway} (${payment.gatewayOrderId})`,
      `payment:${payment.id}`,
      now,
    );

    const invoiceId = insertPaidInvoice(db, payment, now);
    const credited = getPayment(payment.id);

    db.exec('COMMIT');
    return { credited: true, payment: credited, balanceMinor, invoiceId };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction already finished (COMMIT path above) */
    }
    throw err;
  }
}

/**
 * Apply a gateway-reported status to a payment: paid credits the
 * wallet once, anything else just updates the status. Unknown
 * orders return `found: false` (webhooks for other systems sharing
 * the gateway account must still be acknowledged, not retried).
 *
 * @returns {{found: boolean, credited: boolean,
 *            alreadyCredited?: boolean, payment: object|null,
 *            balanceMinor?: number|null, invoiceId?: number|null}}
 */
function settlePaymentFromGateway(gateway, gatewayOrderId, status, rawStatus) {
  ensurePayments();
  const payment = getPaymentByGatewayOrder(gateway, gatewayOrderId);
  if (!payment) {
    return { found: false, credited: false, payment: null };
  }

  if (isPaidStatus(status)) {
    const result = creditPaymentOnce(payment.id, {
      rawStatus: rawStatus ?? status,
    });
    return { found: true, ...result };
  }

  return {
    found: true,
    credited: false,
    payment: updatePaymentStatus(payment.id, status, rawStatus ?? status),
  };
}

module.exports = {
  ensurePayments,
  createPaymentRecord,
  getPayment,
  getPaymentByGatewayOrder,
  listPayments,
  listPendingPayments,
  updatePaymentStatus,
  expireOldPayments,
  creditPaymentOnce,
  settlePaymentFromGateway,
  normalizeStatus,
  isPaidStatus,
};
