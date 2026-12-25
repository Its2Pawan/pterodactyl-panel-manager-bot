'use strict';

/**
 * Billing data store — the single API every command/handler uses to
 * read and write billing state. Backed by SQLite (see ./db.js).
 *
 * Conventions:
 *   - All money is integer minor units (paise/cents): `balanceMinor`,
 *     `priceMinor`, `amountMinor`, ...
 *   - All timestamps are ISO-8601 UTC strings.
 *   - Rows are returned as plain camelCase objects
 *     (`discordId`, `expiresAt`, ...); boolean columns come back as
 *     real booleans (`dmVerified`, `emailVerified`, `suspended`,
 *     `active`).
 *   - `plans.stock = -1` means unlimited stock.
 *   - Balance-changing operations are atomic (`BEGIN IMMEDIATE`) and
 *     always write a `transactions` row.
 *
 * Call `initStore(config.dbPath)` once at startup.
 *
 * Author: Its2Pawan
 */

const { openDb } = require('./db');

let db = null;

/* ------------------------------------------------------------------ */
/* Lifecycle                                                          */
/* ------------------------------------------------------------------ */

/**
 * Open the billing database (creating tables if needed).
 * Safe to call again — the previous handle is closed first.
 *
 * @param {string} [dbPath] Defaults to env DB_PATH or ./data/billing.db
 * @returns {import('node:sqlite').DatabaseSync}
 */
function initStore(dbPath) {
  if (db) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    db = null;
  }
  db = openDb(dbPath || process.env.DB_PATH || './data/billing.db');
  return db;
}

/** The live database handle. Throws if initStore() was not called. */
function getDb() {
  if (!db) {
    throw new Error('Billing store not initialised — call initStore(dbPath) first.');
  }
  return db;
}

/** Close the database handle (shutdown / tests). */
function closeStore() {
  if (db) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    db = null;
  }
}

/* ------------------------------------------------------------------ */
/* Row mapping helpers                                                */
/* ------------------------------------------------------------------ */

const BOOLEAN_FIELDS = new Set([
  'dmVerified',
  'emailVerified',
  'suspended',
  'active',
  'consumed',
]);

function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function camelToSnake(name) {
  return name.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

/** Convert a raw SQLite row to a camelCase plain object (or null). */
function mapRow(row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    const camel = snakeToCamel(key);
    if (value === null || value === undefined) {
      out[camel] = null;
    } else if (BOOLEAN_FIELDS.has(camel)) {
      out[camel] = Boolean(value);
    } else if (typeof value === 'bigint') {
      out[camel] = Number(value);
    } else {
      out[camel] = value;
    }
  }
  return out;
}

function mapRows(rows) {
  return rows.map(mapRow);
}

function nowIso() {
  return new Date().toISOString();
}

function defaultCurrency() {
  return (process.env.CURRENCY || 'INR').trim().toUpperCase() || 'INR';
}

function toDbValue(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/**
 * Insert a row built from camelCase `data`, keeping only `allowed`
 * columns. Returns the inserted row (camelCase).
 */
function insertRow(table, data, allowed) {
  const cols = [];
  const values = [];
  for (const field of allowed) {
    if (data[field] !== undefined) {
      cols.push(camelToSnake(field));
      values.push(toDbValue(data[field]));
    }
  }
  if (!cols.includes('created_at') && allowed.includes('createdAt')) {
    cols.push('created_at');
    values.push(nowIso());
  }
  const placeholders = cols.map(() => '?').join(', ');
  const info = getDb()
    .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`)
    .run(...values);
  return { id: Number(info.lastInsertRowid), changes: Number(info.changes) };
}

/**
 * Update whitelisted camelCase fields of one row.
 * Returns the fresh row via `fetch(id)`, or null if it does not exist.
 */
function updateRow(table, id, patch, allowed, fetch) {
  const sets = [];
  const values = [];
  for (const field of allowed) {
    if (patch && patch[field] !== undefined) {
      sets.push(`${camelToSnake(field)} = ?`);
      values.push(toDbValue(patch[field]));
    }
  }
  if (sets.length === 0) return fetch(id);
  values.push(id);
  getDb()
    .prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values);
  return fetch(id);
}

/** Run `fn` inside BEGIN IMMEDIATE … COMMIT, rolling back on throw. */
function withTx(fn) {
  const handle = getDb();
  handle.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    handle.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      handle.exec('ROLLBACK');
    } catch {
      /* no transaction active */
    }
    throw err;
  }
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/* ------------------------------------------------------------------ */
/* Users                                                              */
/* ------------------------------------------------------------------ */

const USER_FIELDS = [
  'discordId',
  'username',
  'email',
  'passwordHash',
  'pteroUserId',
  'dmVerified',
  'emailVerified',
  'suspended',
  'createdAt',
];

/**
 * Create a user and their (empty) wallet.
 * Unique violations (discordId / username / email) throw the SQLite
 * constraint error.
 *
 * @param {{discordId?: string, username?: string, email?: string,
 *          passwordHash?: string, pteroUserId?: number,
 *          currency?: string}} data
 * @returns {object} The user row (camelCase).
 */
function createUser(data = {}) {
  return withTx(() => {
    const { id } = insertRow('users', data, USER_FIELDS);
    ensureWallet(id, data.currency);
    return getUserById(id);
  });
}

function getUserById(id) {
  return mapRow(getDb().prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function getUserByDiscord(discordId) {
  if (discordId === null || discordId === undefined) return null;
  return mapRow(
    getDb().prepare('SELECT * FROM users WHERE discord_id = ?').get(String(discordId)),
  );
}

function getUserByEmail(email) {
  if (!email) return null;
  return mapRow(
    getDb()
      .prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE')
      .get(String(email).trim()),
  );
}

function getUserByUsername(username) {
  if (!username) return null;
  return mapRow(
    getDb()
      .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
      .get(String(username).trim()),
  );
}

/** Patch a user (camelCase fields). Returns the fresh row or null. */
function updateUser(id, patch = {}) {
  return updateRow('users', id, patch, USER_FIELDS, getUserById);
}

/** Most recent users first. */
function listUsers(limit = 50) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM users ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 50)),
  );
}

/* ------------------------------------------------------------------ */
/* Wallets & transactions                                             */
/* ------------------------------------------------------------------ */

/** Create the wallet if missing; returns the wallet row. */
function ensureWallet(userId, currency) {
  getDb()
    .prepare(
      'INSERT OR IGNORE INTO wallets (user_id, balance_minor, currency) VALUES (?, 0, ?)',
    )
    .run(userId, (currency || defaultCurrency()).toUpperCase());
  return getWallet(userId);
}

/** Wallet row ({ userId, balanceMinor, currency }) or null. */
function getWallet(userId) {
  return mapRow(
    getDb().prepare('SELECT * FROM wallets WHERE user_id = ?').get(userId),
  );
}

function insertTransaction(userId, amountMinor, balanceAfter, meta = {}) {
  const { id } = insertRow(
    'transactions',
    {
      userId,
      amountMinor,
      balanceAfter,
      type: meta.type || 'adjustment',
      description: meta.description ?? null,
      ref: meta.ref ?? null,
    },
    ['userId', 'amountMinor', 'balanceAfter', 'type', 'description', 'ref', 'createdAt'],
  );
  return mapRow(
    getDb().prepare('SELECT * FROM transactions WHERE id = ?').get(id),
  );
}

/**
 * Balance change inside an already-open transaction.
 * Throws err.code === 'INSUFFICIENT_BALANCE' if the result would be
 * negative (the caller rolls back).
 */
function adjustBalanceTx(userId, deltaMinor, meta = {}) {
  ensureWallet(userId, meta.currency);
  const wallet = getWallet(userId);
  const balanceMinor = wallet.balanceMinor + deltaMinor;
  if (balanceMinor < 0) {
    throw codedError(
      'INSUFFICIENT_BALANCE',
      `Insufficient balance: have ${wallet.balanceMinor}, need ${-deltaMinor} (minor units).`,
    );
  }
  getDb()
    .prepare('UPDATE wallets SET balance_minor = ? WHERE user_id = ?')
    .run(balanceMinor, userId);
  const transaction = insertTransaction(userId, deltaMinor, balanceMinor, meta);
  return { balanceMinor, transaction };
}

/**
 * Atomically add `deltaMinor` (may be negative) to a wallet and log a
 * transaction. Throws err.code === 'INSUFFICIENT_BALANCE' — leaving
 * the balance untouched — if it would go negative.
 *
 * @returns {{balanceMinor: number, transaction: object}}
 */
function adjustBalance(userId, deltaMinor, meta = {}) {
  const delta = Math.trunc(Number(deltaMinor));
  if (!Number.isFinite(delta)) {
    throw codedError('INVALID_AMOUNT', 'deltaMinor must be an integer (minor units).');
  }
  return withTx(() => adjustBalanceTx(userId, delta, meta));
}

/**
 * Set the balance to an exact amount, logging the difference as a
 * transaction. `meta.by` (who did it) is folded into the description
 * when no explicit description is given.
 *
 * @returns {{balanceMinor: number, transaction: object}}
 */
function setBalance(userId, amountMinor, meta = {}) {
  const target = Math.trunc(Number(amountMinor));
  if (!Number.isFinite(target) || target < 0) {
    throw codedError('INVALID_AMOUNT', 'amountMinor must be a non-negative integer.');
  }
  return withTx(() => {
    ensureWallet(userId, meta.currency);
    const current = getWallet(userId).balanceMinor;
    const description =
      meta.description ??
      (meta.by ? `Balance set by ${meta.by}` : 'Balance set by admin');
    return adjustBalanceTx(userId, target - current, {
      type: meta.type || 'adjustment',
      description,
      ref: meta.ref ?? null,
    });
  });
}

/** Newest transactions first. */
function listTransactions(userId, limit = 50) {
  return mapRows(
    getDb()
      .prepare(
        'SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(userId, Math.max(1, Number(limit) || 50)),
  );
}

/* ------------------------------------------------------------------ */
/* OTPs                                                               */
/* ------------------------------------------------------------------ */

const OTP_FIELDS = [
  'userId',
  'channel',
  'codeHash',
  'expiresAt',
  'attempts',
  'consumed',
  'createdAt',
];

/** Store a hashed OTP. `expiresAt` is an ISO string. Returns the row. */
function createOtp(userId, channel, codeHash, expiresAt) {
  const { id } = insertRow(
    'otps',
    { userId, channel, codeHash, expiresAt },
    OTP_FIELDS,
  );
  return mapRow(getDb().prepare('SELECT * FROM otps WHERE id = ?').get(id));
}

/** Latest unconsumed OTP for (user, channel), or null. */
function getLatestOtp(userId, channel) {
  return mapRow(
    getDb()
      .prepare(
        `SELECT * FROM otps
          WHERE user_id = ? AND channel = ? AND consumed = 0
          ORDER BY id DESC LIMIT 1`,
      )
      .get(userId, channel),
  );
}

/** Bump the attempt counter; returns the fresh row. */
function incrementOtpAttempts(id) {
  getDb()
    .prepare('UPDATE otps SET attempts = attempts + 1 WHERE id = ?')
    .run(id);
  return mapRow(getDb().prepare('SELECT * FROM otps WHERE id = ?').get(id));
}

/** Mark an OTP used; returns the fresh row. */
function consumeOtp(id) {
  getDb().prepare('UPDATE otps SET consumed = 1 WHERE id = ?').run(id);
  return mapRow(getDb().prepare('SELECT * FROM otps WHERE id = ?').get(id));
}

/** Invalidate every outstanding OTP for (user, channel). */
function invalidateOtps(userId, channel) {
  const info = getDb()
    .prepare(
      'UPDATE otps SET consumed = 1 WHERE user_id = ? AND channel = ? AND consumed = 0',
    )
    .run(userId, channel);
  return Number(info.changes);
}

/* ------------------------------------------------------------------ */
/* Plans                                                              */
/* ------------------------------------------------------------------ */

const PLAN_FIELDS = [
  'name',
  'description',
  'priceMinor',
  'currency',
  'durationDays',
  'memoryMb',
  'cpuPercent',
  'diskMb',
  'databases',
  'backups',
  'allocations',
  'eggId',
  'nestId',
  'nodeId',
  'stock',
  'active',
  'createdAt',
];

/**
 * Create a plan. `stock: -1` (default) means unlimited.
 * @returns {object} The plan row (camelCase).
 */
function createPlan(data = {}) {
  const { id } = insertRow(
    'plans',
    { currency: defaultCurrency(), ...data },
    PLAN_FIELDS,
  );
  return getPlan(id);
}

function getPlan(id) {
  return mapRow(getDb().prepare('SELECT * FROM plans WHERE id = ?').get(id));
}

function getPlanByName(name) {
  if (!name) return null;
  return mapRow(
    getDb()
      .prepare('SELECT * FROM plans WHERE name = ? COLLATE NOCASE')
      .get(String(name).trim()),
  );
}

/** Plans cheapest-first. Pass { activeOnly: true } to hide inactive. */
function listPlans(options = {}) {
  const where = options && options.activeOnly ? 'WHERE active = 1' : '';
  return mapRows(
    getDb()
      .prepare(`SELECT * FROM plans ${where} ORDER BY price_minor ASC, id ASC`)
      .all(),
  );
}

/** Patch a plan (camelCase fields). Returns the fresh row or null. */
function updatePlan(id, patch = {}) {
  return updateRow('plans', id, patch, PLAN_FIELDS, getPlan);
}

/** Delete a plan. Returns true if a row was removed. */
function deletePlan(id) {
  const info = getDb().prepare('DELETE FROM plans WHERE id = ?').run(id);
  return Number(info.changes) > 0;
}

/** How many services on this plan are currently active (for stock). */
function countActiveServicesForPlan(planId) {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM services WHERE plan_id = ? AND status = 'active'",
    )
    .get(planId);
  return Number(row.n);
}

/* ------------------------------------------------------------------ */
/* Orders                                                             */
/* ------------------------------------------------------------------ */

const ORDER_FIELDS = ['userId', 'planId', 'amountMinor', 'status', 'createdAt'];

function createOrder(data = {}) {
  const { id } = insertRow('orders', { status: 'pending', ...data }, ORDER_FIELDS);
  return getOrder(id);
}

function getOrder(id) {
  return mapRow(getDb().prepare('SELECT * FROM orders WHERE id = ?').get(id));
}

function listOrders(userId, limit = 50) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, Math.max(1, Number(limit) || 50)),
  );
}

function listAllOrders(limit = 100) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 100)),
  );
}

function updateOrder(id, patch = {}) {
  return updateRow('orders', id, patch, ORDER_FIELDS, getOrder);
}

/* ------------------------------------------------------------------ */
/* Invoices                                                           */
/* ------------------------------------------------------------------ */

const INVOICE_FIELDS = [
  'userId',
  'orderId',
  'amountMinor',
  'status',
  'createdAt',
  'paidAt',
];

function createInvoice(data = {}) {
  const { id } = insertRow(
    'invoices',
    { status: 'unpaid', ...data },
    INVOICE_FIELDS,
  );
  return getInvoice(id);
}

function getInvoice(id) {
  return mapRow(getDb().prepare('SELECT * FROM invoices WHERE id = ?').get(id));
}

function getInvoiceByOrder(orderId) {
  return mapRow(
    getDb().prepare('SELECT * FROM invoices WHERE order_id = ? ORDER BY id DESC').get(orderId),
  );
}

function listInvoices(userId, limit = 50) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM invoices WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, Math.max(1, Number(limit) || 50)),
  );
}

function updateInvoice(id, patch = {}) {
  return updateRow('invoices', id, patch, INVOICE_FIELDS, getInvoice);
}

/* ------------------------------------------------------------------ */
/* Services                                                           */
/* ------------------------------------------------------------------ */

const SERVICE_FIELDS = [
  'userId',
  'planId',
  'orderId',
  'pteroServerId',
  'pteroIdentifier',
  'serverName',
  'status',
  'expiresAt',
  'createdAt',
];

function createService(data = {}) {
  const { id } = insertRow(
    'services',
    { status: 'active', ...data },
    SERVICE_FIELDS,
  );
  return getService(id);
}

function getService(id) {
  return mapRow(getDb().prepare('SELECT * FROM services WHERE id = ?').get(id));
}

function listServices(userId) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM services WHERE user_id = ? ORDER BY id DESC')
      .all(userId),
  );
}

function listAllServices(limit = 100) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM services ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 100)),
  );
}

function updateService(id, patch = {}) {
  return updateRow('services', id, patch, SERVICE_FIELDS, getService);
}

/** Active services whose expiry has passed (for the expiry job). */
function listExpiredServices(now = nowIso()) {
  return mapRows(
    getDb()
      .prepare(
        `SELECT * FROM services
          WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
          ORDER BY expires_at ASC`,
      )
      .all(now),
  );
}

/* ------------------------------------------------------------------ */
/* Redeem codes                                                       */
/* ------------------------------------------------------------------ */

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase();
}

/**
 * Create a redeem code. `expiresAt` may be null (never expires).
 * @returns {object} The redeem-code row (camelCase).
 */
function createRedeemCode(data = {}) {
  insertRow(
    'redeem_codes',
    {
      code: normalizeCode(data.code),
      amountMinor: data.amountMinor,
      maxUses: data.maxUses ?? 1,
      expiresAt: data.expiresAt ?? null,
      active: data.active ?? true,
      createdBy: data.createdBy ?? null,
    },
    ['code', 'amountMinor', 'maxUses', 'uses', 'expiresAt', 'active', 'createdBy', 'createdAt'],
  );
  return getRedeemCode(data.code);
}

function getRedeemCode(code) {
  return mapRow(
    getDb()
      .prepare('SELECT * FROM redeem_codes WHERE code = ?')
      .get(normalizeCode(code)),
  );
}

function listRedeemCodes() {
  return mapRows(
    getDb().prepare('SELECT * FROM redeem_codes ORDER BY created_at DESC, code ASC').all(),
  );
}

/**
 * Redeem a code into a user's wallet — atomically checks the code,
 * records the use, bumps the counter and credits the balance with a
 * transaction log entry.
 *
 * @throws err.code: 'CODE_INVALID' | 'CODE_EXPIRED' | 'CODE_USED'
 *                   | 'CODE_EXHAUSTED'
 * @returns {{amountMinor: number, balanceMinor: number,
 *            transaction: object, code: object}}
 */
function redeemCode(userId, code) {
  const normalized = normalizeCode(code);
  return withTx(() => {
    const row = getRedeemCode(normalized);
    if (!row || !row.active) {
      throw codedError('CODE_INVALID', 'That redeem code is not valid.');
    }
    if (row.expiresAt && row.expiresAt <= nowIso()) {
      throw codedError('CODE_EXPIRED', 'That redeem code has expired.');
    }
    const already = getDb()
      .prepare('SELECT 1 AS x FROM redeem_uses WHERE code = ? AND user_id = ?')
      .get(normalized, userId);
    if (already) {
      throw codedError('CODE_USED', 'You have already redeemed that code.');
    }
    if (row.uses >= row.maxUses) {
      throw codedError('CODE_EXHAUSTED', 'That redeem code has no uses left.');
    }

    getDb()
      .prepare('INSERT INTO redeem_uses (code, user_id, used_at) VALUES (?, ?, ?)')
      .run(normalized, userId, nowIso());
    getDb()
      .prepare('UPDATE redeem_codes SET uses = uses + 1 WHERE code = ?')
      .run(normalized);

    const { balanceMinor, transaction } = adjustBalanceTx(userId, row.amountMinor, {
      type: 'redeem',
      description: `Redeem code ${normalized}`,
      ref: normalized,
    });

    return {
      amountMinor: row.amountMinor,
      balanceMinor,
      transaction,
      code: getRedeemCode(normalized),
    };
  });
}

/* ------------------------------------------------------------------ */
/* Top-up requests                                                    */
/* ------------------------------------------------------------------ */

const TOPUP_FIELDS = [
  'userId',
  'amountMinor',
  'method',
  'note',
  'status',
  'reviewedBy',
  'createdAt',
  'reviewedAt',
];

function createTopup(data = {}) {
  const { id } = insertRow(
    'topup_requests',
    { status: 'pending', ...data },
    TOPUP_FIELDS,
  );
  return getTopup(id);
}

function getTopup(id) {
  return mapRow(
    getDb().prepare('SELECT * FROM topup_requests WHERE id = ?').get(id),
  );
}

function listTopups(userId) {
  return mapRows(
    getDb()
      .prepare('SELECT * FROM topup_requests WHERE user_id = ? ORDER BY id DESC')
      .all(userId),
  );
}

/** Pending top-ups, oldest first (review queue). */
function listPendingTopups() {
  return mapRows(
    getDb()
      .prepare(
        "SELECT * FROM topup_requests WHERE status = 'pending' ORDER BY id ASC",
      )
      .all(),
  );
}

/**
 * Approve or reject a top-up request. Approving credits the wallet
 * atomically with a transaction log entry. A request can only be
 * reviewed once.
 *
 * @param {number} id
 * @param {{status: 'approved'|'rejected', reviewedBy?: string}} review
 * @throws err.code: 'TOPUP_NOT_FOUND' | 'TOPUP_ALREADY_REVIEWED'
 *                   | 'INVALID_STATUS'
 * @returns {object} The top-up row; `balanceMinor` is included when
 *                   the request was approved.
 */
function reviewTopup(id, review = {}) {
  const status = String(review.status || '').toLowerCase();
  if (status !== 'approved' && status !== 'rejected') {
    throw codedError('INVALID_STATUS', "status must be 'approved' or 'rejected'.");
  }
  return withTx(() => {
    const topup = getTopup(id);
    if (!topup) {
      throw codedError('TOPUP_NOT_FOUND', `Top-up request ${id} does not exist.`);
    }
    if (topup.status !== 'pending') {
      throw codedError(
        'TOPUP_ALREADY_REVIEWED',
        `Top-up request ${id} was already ${topup.status}.`,
      );
    }

    getDb()
      .prepare(
        'UPDATE topup_requests SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
      )
      .run(status, review.reviewedBy ?? null, nowIso(), id);

    const updated = getTopup(id);
    if (status === 'approved') {
      const { balanceMinor } = adjustBalanceTx(topup.userId, topup.amountMinor, {
        type: 'topup',
        description: `Top-up approved${topup.method ? ` via ${topup.method}` : ''}`,
        ref: `topup:${id}`,
      });
      updated.balanceMinor = balanceMinor;
    }
    return updated;
  });
}

/* ------------------------------------------------------------------ */
/* Stats                                                              */
/* ------------------------------------------------------------------ */

/**
 * Headline numbers for admin dashboards.
 * `revenueMinor` is the sum of paid invoices.
 *
 * @returns {{users: number, orders: number, activeServices: number,
 *            revenueMinor: number, pendingTopups: number}}
 */
function getStats() {
  const handle = getDb();
  const count = (sql) => Number(handle.prepare(sql).get().n);
  return {
    users: count('SELECT COUNT(*) AS n FROM users'),
    orders: count('SELECT COUNT(*) AS n FROM orders'),
    activeServices: count(
      "SELECT COUNT(*) AS n FROM services WHERE status = 'active'",
    ),
    revenueMinor: count(
      "SELECT COALESCE(SUM(amount_minor), 0) AS n FROM invoices WHERE status = 'paid'",
    ),
    pendingTopups: count(
      "SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'pending'",
    ),
  };
}

module.exports = {
  initStore,
  getDb,
  closeStore,

  createUser,
  getUserByDiscord,
  getUserByEmail,
  getUserByUsername,
  getUserById,
  updateUser,
  listUsers,

  ensureWallet,
  getWallet,
  adjustBalance,
  setBalance,
  listTransactions,

  createOtp,
  getLatestOtp,
  incrementOtpAttempts,
  consumeOtp,
  invalidateOtps,

  createPlan,
  getPlan,
  getPlanByName,
  listPlans,
  updatePlan,
  deletePlan,
  countActiveServicesForPlan,

  createOrder,
  getOrder,
  listOrders,
  listAllOrders,
  updateOrder,

  createInvoice,
  getInvoice,
  getInvoiceByOrder,
  listInvoices,
  updateInvoice,

  createService,
  getService,
  listServices,
  listAllServices,
  updateService,
  listExpiredServices,

  createRedeemCode,
  getRedeemCode,
  listRedeemCodes,
  redeemCode,

  createTopup,
  getTopup,
  listTopups,
  listPendingTopups,
  reviewTopup,

  getStats,
};
