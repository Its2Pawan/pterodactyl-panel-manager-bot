'use strict';

/**
 * SQLite database for the billing system (users, wallets, plans,
 * orders, invoices, services, redeem codes, top-ups, OTPs).
 *
 * Uses the built-in `node:sqlite` module (Node >= 22.5, verified on
 * Node 24) — no native dependency to compile. The database file and
 * its parent directory are created automatically, WAL mode is enabled
 * so reads do not block the single writer, and every table is created
 * with `CREATE TABLE IF NOT EXISTS`, so opening an existing database
 * is always safe.
 *
 * All money is stored as integer minor units (paise/cents) in
 * `*_minor` columns. All timestamps are ISO-8601 UTC strings.
 *
 * Author: Its2Pawan
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id     TEXT UNIQUE,
  username       TEXT UNIQUE,
  email          TEXT UNIQUE,
  password_hash  TEXT,
  ptero_user_id  INTEGER,
  dm_verified    INTEGER NOT NULL DEFAULT 0,
  email_verified INTEGER NOT NULL DEFAULT 0,
  suspended      INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wallets (
  user_id       INTEGER PRIMARY KEY,
  balance_minor INTEGER NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'INR'
);

CREATE TABLE IF NOT EXISTS transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  amount_minor  INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  type          TEXT NOT NULL,
  description   TEXT,
  ref           TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions (user_id, id DESC);

CREATE TABLE IF NOT EXISTS otps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  channel    TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  consumed   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_otps_user_channel ON otps (user_id, channel, id DESC);

CREATE TABLE IF NOT EXISTS plans (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  description   TEXT,
  price_minor   INTEGER NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'INR',
  duration_days INTEGER NOT NULL DEFAULT 30,
  memory_mb     INTEGER NOT NULL DEFAULT 1024,
  cpu_percent   INTEGER NOT NULL DEFAULT 100,
  disk_mb       INTEGER NOT NULL DEFAULT 5120,
  databases     INTEGER NOT NULL DEFAULT 0,
  backups       INTEGER NOT NULL DEFAULT 0,
  allocations   INTEGER NOT NULL DEFAULT 1,
  egg_id        INTEGER,
  nest_id       INTEGER,
  node_id       INTEGER,
  stock         INTEGER NOT NULL DEFAULT -1,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  plan_id      INTEGER,
  amount_minor INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders (user_id, id DESC);

CREATE TABLE IF NOT EXISTS invoices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  order_id     INTEGER,
  amount_minor INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'unpaid',
  created_at   TEXT NOT NULL,
  paid_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoices_user ON invoices (user_id, id DESC);

CREATE TABLE IF NOT EXISTS services (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           INTEGER NOT NULL,
  plan_id           INTEGER,
  order_id          INTEGER,
  ptero_server_id   INTEGER,
  ptero_identifier  TEXT,
  server_name       TEXT,
  status            TEXT NOT NULL DEFAULT 'active',
  expires_at        TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_services_user ON services (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_services_expiry ON services (status, expires_at);

CREATE TABLE IF NOT EXISTS redeem_codes (
  code         TEXT PRIMARY KEY,
  amount_minor INTEGER NOT NULL,
  max_uses     INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  expires_at   TEXT,
  active       INTEGER NOT NULL DEFAULT 1,
  created_by   TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redeem_uses (
  code    TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  used_at TEXT NOT NULL,
  PRIMARY KEY (code, user_id)
);

CREATE TABLE IF NOT EXISTS topup_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL,
  method       TEXT,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  reviewed_by  TEXT,
  created_at   TEXT NOT NULL,
  reviewed_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_topups_user ON topup_requests (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topups_status ON topup_requests (status, id);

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

/**
 * Open (creating if needed) the billing database at `dbPath`.
 * Pass ':memory:' for an ephemeral database (tests).
 *
 * @param {string} dbPath File path or ':memory:'.
 * @returns {import('node:sqlite').DatabaseSync}
 */
function openDb(dbPath) {
  const target = dbPath || './data/billing.db';

  if (target !== ':memory:') {
    const dir = path.dirname(path.resolve(target));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(target);

  if (target !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  return db;
}

module.exports = { openDb, SCHEMA };
