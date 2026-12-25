'use strict';

/**
 * Multi-currency support for billing: currency registry, per-user
 * display currency, and minor-unit conversion.
 *
 * Money is stored as integer minor units (paise/cents; for
 * zero-decimal currencies like JPY the minor unit is the whole yen).
 * Wallet credit is always INR paise — `rate_to_inr` says how many
 * rupees one major unit of a currency is worth, and conversions go
 * through it with the decimal places of both sides adjusted.
 *
 * The default currency is INR unless an admin changes it with
 * setDefaultCurrency(); exactly one currency is default at a time.
 * A user's chosen currency only affects display / payment amounts —
 * it never changes what the wallet is credited (INR paise).
 *
 * Every function goes through store.getDb(). Tables are also created
 * and seeded here (idempotently), so this module works on a database
 * created before the currencies / user_currency / payments tables
 * existed. Seeding uses INSERT OR IGNORE: admin edits to rates,
 * symbols or enabled flags are never overwritten.
 *
 * Author: Its2Pawan
 */

const store = require('./store');

/**
 * Seed currencies. NOTE: these rates are starting values only — they
 * are admin-editable (upsertCurrency) and are NOT live exchange rates.
 * Nothing here fetches a live rate.
 */
const SEED_CURRENCIES = [
  { code: 'INR', symbol: '₹', rateToInr: 1, decimals: 2, enabled: 1, isDefault: 1 },
  { code: 'USD', symbol: '$', rateToInr: 83, decimals: 2, enabled: 1, isDefault: 0 },
  { code: 'EUR', symbol: '€', rateToInr: 90, decimals: 2, enabled: 1, isDefault: 0 },
  { code: 'GBP', symbol: '£', rateToInr: 105, decimals: 2, enabled: 1, isDefault: 0 },
  { code: 'JPY', symbol: '¥', rateToInr: 0.55, decimals: 0, enabled: 1, isDefault: 0 },
];

const DEFAULT_CODE = 'INR';

/** Display locale per currency (grouping only; symbol is prepended). */
const LOCALES = {
  INR: 'en-IN',
  USD: 'en-US',
  EUR: 'en-IE',
  GBP: 'en-GB',
  JPY: 'ja-JP',
};

/* Same DDL as db.js SCHEMA — duplicated so an old database gains the
 * tables the first time any currency function runs. */
const TABLES_SQL = `
CREATE TABLE IF NOT EXISTS currencies (
  code        TEXT PRIMARY KEY,
  symbol      TEXT,
  rate_to_inr REAL,
  decimals    INTEGER DEFAULT 2,
  enabled     INTEGER DEFAULT 1,
  is_default  INTEGER DEFAULT 0,
  updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_currencies_enabled ON currencies (enabled, is_default);

CREATE TABLE IF NOT EXISTS user_currency (
  user_id    INTEGER PRIMARY KEY,
  currency   TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER,
  gateway          TEXT,
  gateway_order_id TEXT,
  amount_minor     INTEGER,
  currency         TEXT,
  credit_minor     INTEGER,
  status           TEXT DEFAULT 'pending',
  payment_url      TEXT,
  qr_url           TEXT,
  raw_status       TEXT,
  credited_at      TEXT,
  expires_at       TEXT,
  created_at       TEXT,
  updated_at       TEXT,
  UNIQUE (gateway, gateway_order_id)
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status, id);
CREATE INDEX IF NOT EXISTS idx_payments_gateway_order ON payments (gateway, gateway_order_id);
`;

/* Handle for which tables+seed have already been ensured, so the DDL
 * does not run on every call. Re-checked whenever the store is
 * re-initialised (new handle), e.g. a fresh ':memory:' in tests. */
let ensuredFor = null;

function nowIso() {
  return new Date().toISOString();
}

/** Normalise a currency code, or return null if it is not usable. */
function normalizeCode(code) {
  if (code === null || code === undefined) return null;
  const cleaned = String(code).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cleaned) ? cleaned : null;
}

function requireCode(code) {
  const normalized = normalizeCode(code);
  if (!normalized) {
    throw new Error(`Invalid currency code: ${String(code)}`);
  }
  return normalized;
}

/** Clamp a decimals value to a sane integer (0..6), default 2. */
function normalizeDecimals(decimals, fallback = 2) {
  if (decimals === null || decimals === undefined) return fallback;
  const value = Number(decimals);
  if (!Number.isInteger(value) || value < 0 || value > 6) {
    throw new Error(`Invalid decimals: ${String(decimals)} (expected integer 0-6)`);
  }
  return value;
}

function toFlag(value, fallback) {
  if (value === null || value === undefined) return fallback;
  return value ? 1 : 0;
}

/**
 * Shape a DB row for callers: camelCase fields (store convention)
 * with the snake_case rate/default/updated fields kept alongside so
 * either naming works. `enabled` / `isDefault` are real booleans.
 */
function mapCurrency(row) {
  if (!row) return null;
  const decimals =
    row.decimals === null || row.decimals === undefined ? 2 : Number(row.decimals);
  const rateToInr = Number(row.rate_to_inr);
  return {
    code: row.code,
    symbol: row.symbol || row.code,
    rateToInr,
    rate_to_inr: rateToInr,
    decimals,
    enabled: Boolean(row.enabled),
    isDefault: Boolean(row.is_default),
    is_default: row.is_default ? 1 : 0,
    updatedAt: row.updated_at || null,
    updated_at: row.updated_at || null,
  };
}

/* ------------------------------------------------------------------ */
/* Setup                                                              */
/* ------------------------------------------------------------------ */

/**
 * Create the currencies / user_currency / payments tables if needed
 * and seed the built-in currencies. Idempotent and safe on an old
 * database: existing rows (admin-edited rates etc.) are untouched,
 * and afterwards exactly one currency is the default — INR when no
 * default was ever chosen.
 *
 * @returns {object[]} All currencies (see listCurrencies).
 */
function ensureCurrencies() {
  const db = store.getDb();
  db.exec(TABLES_SQL);

  const insert = db.prepare(
    `INSERT OR IGNORE INTO currencies
       (code, symbol, rate_to_inr, decimals, enabled, is_default, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const stamp = nowIso();
  for (const seed of SEED_CURRENCIES) {
    insert.run(
      seed.code,
      seed.symbol,
      seed.rateToInr,
      seed.decimals,
      seed.enabled,
      seed.isDefault,
      stamp,
    );
  }

  // Exactly one default: none chosen yet -> INR; several (only via
  // manual DB edits) -> keep the first enabled one, clear the rest.
  const defaults = db
    .prepare(
      'SELECT code, enabled FROM currencies WHERE is_default = 1 ORDER BY enabled DESC, code ASC',
    )
    .all();
  if (defaults.length === 0) {
    db.prepare('UPDATE currencies SET is_default = 1 WHERE code = ?').run(DEFAULT_CODE);
  } else if (defaults.length > 1) {
    const keep = defaults[0].code;
    db.prepare('UPDATE currencies SET is_default = 0 WHERE code != ?').run(keep);
  }

  ensuredFor = db;
  return listCurrencies();
}

/** Run ensureCurrencies() once per database handle. */
function db() {
  const handle = store.getDb();
  if (ensuredFor !== handle) ensureCurrencies();
  return handle;
}

/* ------------------------------------------------------------------ */
/* Registry                                                           */
/* ------------------------------------------------------------------ */

/**
 * All currencies, default first then alphabetical.
 * @param {{enabledOnly?: boolean}} [options]
 * @returns {object[]}
 */
function listCurrencies({ enabledOnly = false } = {}) {
  const rows = db()
    .prepare(
      `SELECT * FROM currencies
        ${enabledOnly ? 'WHERE enabled = 1' : ''}
        ORDER BY is_default DESC, code ASC`,
    )
    .all();
  return rows.map(mapCurrency);
}

/**
 * One currency by code (case-insensitive), or null if unknown.
 * @param {string} code
 * @returns {object|null}
 */
function getCurrency(code) {
  const normalized = normalizeCode(code);
  if (!normalized) return null;
  const row = db()
    .prepare('SELECT * FROM currencies WHERE code = ?')
    .get(normalized);
  return mapCurrency(row);
}

/** Like getCurrency, but throws for unknown codes (mutators/conversion). */
function requireCurrency(code) {
  const normalized = requireCode(code);
  const row = getCurrency(normalized);
  if (!row) throw new Error(`Unknown currency: ${normalized}`);
  return row;
}

/**
 * Create or update a currency (admin). Omitted fields keep their
 * existing values on update; a new currency defaults to symbol=code,
 * decimals=2, enabled=true and is never made default here — use
 * setDefaultCurrency() for that.
 *
 * @param {{code: string, symbol?: string, rateToInr: number,
 *          decimals?: number, enabled?: boolean}} input
 *        rateToInr = rupees per 1 major unit, must be > 0.
 * @returns {object} The saved currency row.
 */
function upsertCurrency({ code, symbol, rateToInr, decimals, enabled } = {}) {
  const normalized = requireCode(code);
  const handle = db();
  const existing = getCurrency(normalized);

  const rate =
    rateToInr === null || rateToInr === undefined
      ? existing && existing.rateToInr
      : Number(rateToInr);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(
      `Invalid rateToInr for ${normalized}: ${String(rateToInr)} (expected a number > 0)`,
    );
  }

  const finalSymbol =
    symbol === null || symbol === undefined || String(symbol).trim() === ''
      ? (existing && existing.symbol) || normalized
      : String(symbol).trim();
  const finalDecimals = normalizeDecimals(
    decimals,
    existing ? existing.decimals : 2,
  );
  const finalEnabled = toFlag(enabled, existing ? (existing.enabled ? 1 : 0) : 1);

  handle
    .prepare(
      `INSERT INTO currencies
         (code, symbol, rate_to_inr, decimals, enabled, is_default, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(code) DO UPDATE SET
         symbol = excluded.symbol,
         rate_to_inr = excluded.rate_to_inr,
         decimals = excluded.decimals,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .run(normalized, finalSymbol, rate, finalDecimals, finalEnabled, nowIso());

  return getCurrency(normalized);
}

/**
 * Enable/disable a currency for users. Disabling the default is
 * allowed (admin's call); it stays the default until changed.
 * @returns {object} The updated currency row.
 */
function setCurrencyEnabled(code, enabled) {
  const row = requireCurrency(code);
  db()
    .prepare('UPDATE currencies SET enabled = ?, updated_at = ? WHERE code = ?')
    .run(enabled ? 1 : 0, nowIso(), row.code);
  return getCurrency(row.code);
}

/**
 * Make `code` the one and only default currency (also enables it —
 * a disabled default would strand every user without a choice).
 * @returns {object} The new default currency row.
 */
function setDefaultCurrency(code) {
  const row = requireCurrency(code);
  const handle = db();
  handle.exec('BEGIN IMMEDIATE');
  try {
    handle.prepare('UPDATE currencies SET is_default = 0').run();
    handle
      .prepare(
        'UPDATE currencies SET is_default = 1, enabled = 1, updated_at = ? WHERE code = ?',
      )
      .run(nowIso(), row.code);
    handle.exec('COMMIT');
  } catch (err) {
    try {
      handle.exec('ROLLBACK');
    } catch {
      /* no transaction active */
    }
    throw err;
  }
  return getCurrency(row.code);
}

/**
 * The current default currency row. INR (₹) unless an admin changed it.
 * @returns {object}
 */
function getDefaultCurrency() {
  const row = db()
    .prepare(
      'SELECT * FROM currencies WHERE is_default = 1 ORDER BY code ASC LIMIT 1',
    )
    .get();
  return mapCurrency(row) || getCurrency(DEFAULT_CODE);
}

/* ------------------------------------------------------------------ */
/* Per-user currency                                                  */
/* ------------------------------------------------------------------ */

/**
 * Validate a user id for binding. Accepts an integer number or a
 * numeric string; oversized numeric strings bind as BigInt so no
 * precision is lost.
 */
function normalizeUserId(userId) {
  if (typeof userId === 'bigint') return userId;
  if (typeof userId === 'number' && Number.isInteger(userId)) return userId;
  if (typeof userId === 'string' && /^-?\d+$/.test(userId.trim())) {
    const text = userId.trim();
    const asNumber = Number(text);
    return Number.isSafeInteger(asNumber) ? asNumber : BigInt(text);
  }
  throw new Error(`Invalid userId: ${String(userId)}`);
}

/**
 * The user's chosen currency row. Falls back to the default (INR ₹
 * unless admin changed it) when the user never chose, or their
 * choice was removed/disabled.
 *
 * @param {number|string} userId Internal users.id.
 * @returns {object} Currency row.
 */
function getUserCurrency(userId) {
  const id = normalizeUserId(userId);
  const row = db()
    .prepare(
      `SELECT c.* FROM user_currency uc
         JOIN currencies c ON c.code = uc.currency
        WHERE uc.user_id = ?`,
    )
    .get(id);
  const currency = mapCurrency(row);
  if (currency && currency.enabled) return currency;
  return getDefaultCurrency();
}

/**
 * Save the user's display/payment currency. The currency must exist
 * and be enabled.
 * @param {number|string} userId Internal users.id.
 * @param {string} code
 * @returns {object} The chosen currency row.
 */
function setUserCurrency(userId, code) {
  const id = normalizeUserId(userId);
  const row = requireCurrency(code);
  if (!row.enabled) {
    throw new Error(`Currency is disabled: ${row.code}`);
  }
  db()
    .prepare(
      `INSERT INTO user_currency (user_id, currency, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         currency = excluded.currency,
         updated_at = excluded.updated_at`,
    )
    .run(id, row.code, nowIso());
  return row;
}

/* ------------------------------------------------------------------ */
/* Conversion                                                         */
/* ------------------------------------------------------------------ */

/**
 * Fraction digits (minor-unit exponent) for a currency code or row:
 * minorDigits('JPY') -> 0, minorDigits('INR') -> 2. Unknown codes
 * and a not-yet-initialised store fall back to the seed values / 2.
 *
 * @param {string|object|null|undefined} codeOrRow
 * @returns {number}
 */
function minorDigits(codeOrRow) {
  if (codeOrRow && typeof codeOrRow === 'object') {
    const value = Number(codeOrRow.decimals);
    return Number.isInteger(value) && value >= 0 && value <= 6 ? value : 2;
  }
  const normalized = normalizeCode(codeOrRow);
  if (!normalized) return 2;
  try {
    const row = getCurrency(normalized);
    if (row) return row.decimals;
  } catch {
    /* store not initialised yet — fall through to seed values */
  }
  const seed = SEED_CURRENCIES.find((entry) => entry.code === normalized);
  return seed ? seed.decimals : 2;
}

/** Round half away from zero (money-safe for negatives/refunds). */
function roundMinor(value) {
  const rounded = Math.sign(value) * Math.round(Math.abs(value));
  if (!Number.isSafeInteger(rounded)) {
    throw new Error(`Converted amount out of range: ${value}`);
  }
  return rounded === 0 ? 0 : rounded; // avoid -0
}

/**
 * Convert integer minor units between currencies via rate_to_inr,
 * adjusting for both sides' decimal places:
 *   toMinor = amountMinor * (rateFrom / rateTo) * 10^(decTo - decFrom)
 * e.g. convertMinor(100, 'USD', 'INR') -> 8300 (paise) at rate 83,
 *      convertMinor(1000, 'JPY', 'INR') -> 55000 at rate 0.55.
 * Result is rounded to the nearest minor unit. Unknown codes throw.
 *
 * @param {number} amountMinor
 * @param {string} fromCode
 * @param {string} toCode
 * @returns {number} Integer minor units in toCode.
 */
function convertMinor(amountMinor, fromCode, toCode) {
  const amount = Number(amountMinor);
  if (!Number.isFinite(amount)) {
    throw new Error(`Invalid amountMinor: ${String(amountMinor)}`);
  }
  const from = requireCurrency(fromCode);
  const to = requireCurrency(toCode);
  if (from.code === to.code) return roundMinor(amount);

  const value =
    amount *
    (from.rateToInr / to.rateToInr) *
    10 ** (to.decimals - from.decimals);
  return roundMinor(value);
}

/**
 * INR paise -> minor units of `toCode` (display / payment amount).
 * @param {number} minorInr
 * @param {string} toCode
 * @returns {number}
 */
function convertFromInr(minorInr, toCode) {
  return convertMinor(minorInr, DEFAULT_CODE, toCode);
}

/**
 * Minor units of `fromCode` -> INR paise to credit to the wallet.
 * @param {number} minor
 * @param {string} fromCode
 * @returns {number}
 */
function convertToInr(minor, fromCode) {
  return convertMinor(minor, fromCode, DEFAULT_CODE);
}

/* ------------------------------------------------------------------ */
/* Display / input                                                    */
/* ------------------------------------------------------------------ */

/**
 * Format minor units with the currency's symbol, locale grouping and
 * decimal places: formatCurrency(100000, 'INR') -> "₹1,000.00",
 * formatCurrency(2599, 'USD') -> "$25.99",
 * formatCurrency(1000, 'JPY') -> "¥1,000". No code -> default
 * currency. Unknown codes render as "XYZ 100.00".
 *
 * @param {number} minor
 * @param {string} [code]
 * @returns {string}
 */
function formatCurrency(minor, code) {
  let row = null;
  const normalized = normalizeCode(code);
  try {
    row = normalized ? getCurrency(normalized) : getDefaultCurrency();
  } catch {
    /* store not initialised yet — fall back to seed values below */
  }
  if (!row) {
    const fallbackCode = normalized || DEFAULT_CODE;
    const seed = SEED_CURRENCIES.find((entry) => entry.code === fallbackCode);
    row = seed
      ? { code: seed.code, symbol: seed.symbol, decimals: seed.decimals }
      : { code: fallbackCode, symbol: null, decimals: 2 };
  }

  const decimals = minorDigits(row);
  const value = (Number(minor) || 0) / 10 ** decimals;
  const amount = Math.abs(value).toLocaleString(LOCALES[row.code] || 'en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const body = row.symbol ? `${row.symbol}${amount}` : `${row.code} ${amount}`;
  return value < 0 ? `-${body}` : body;
}

/**
 * Parse a user-typed amount into minor units of `code`, honouring
 * that currency's decimal places. Accepts "100", "100.50", "₹1,000",
 * "$ 25.99", "¥1000", "25.99 USD", 42, 9.99. Rejects negatives,
 * more fraction digits than the currency allows (any fraction for
 * JPY), and junk.
 *
 * @param {string|number} input
 * @param {string} code
 * @returns {number|null} Minor units, or null if unparseable.
 */
function parseAmountForCurrency(input, code) {
  if (input === null || input === undefined) return null;
  const decimals = minorDigits(code);

  const cleaned = String(input)
    .trim()
    .replace(/[₹$€£¥,\s]/g, '')
    .replace(/^[A-Za-z]{3}/, '') // tolerate a leading currency code
    .replace(/[A-Za-z]{3}$/, ''); // ...or a trailing one

  const pattern =
    decimals === 0
      ? /^\d+$/
      : new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`);
  if (!pattern.test(cleaned)) return null;

  const [whole, fraction = ''] = cleaned.split('.');
  const minor =
    Number(whole) * 10 ** decimals +
    (decimals === 0 ? 0 : Number(fraction.padEnd(decimals, '0') || '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

module.exports = {
  ensureCurrencies,
  listCurrencies,
  getCurrency,
  upsertCurrency,
  setCurrencyEnabled,
  setDefaultCurrency,
  getDefaultCurrency,
  getUserCurrency,
  setUserCurrency,
  minorDigits,
  convertMinor,
  convertFromInr,
  convertToInr,
  formatCurrency,
  parseAmountForCurrency,
};
