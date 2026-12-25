'use strict';

/**
 * Admin billing panels (Components V2) + shared billing helpers.
 *
 * Panel builders are pure: they take already-fetched rows and return a
 * ready-to-send payload from src/components/ui.js panel(), so both the
 * admin commands and the billing-interactions handler can reuse them.
 *
 *   buildDashboardPanel({ stats, plansCount, config, smtpConfigured })
 *   buildPendingTopupsPanel(topups, config)
 *   buildPlansAdminPanel(plans, config)
 *
 * Button custom IDs emitted here (handled by billing-interactions):
 *   bill:plancreate                 open plan wizard step 1
 *   bill:planlist                   refresh plan list
 *   bill:planedit:<id>              edit plan (wizard)
 *   bill:plantoggle:<id>            activate / deactivate plan
 *   bill:plandelete:<id>            ask delete confirmation
 *   bill:topupapprove:<id>          approve pending top-up
 *   bill:topupreject:<id>           reject pending top-up
 *   bill:admindashboard             refresh admin dashboard
 *   bill:admintopups                refresh pending top-ups
 *
 * Credit: Its2Pawan
 */

const { panel, truncate } = require('../components/ui');

// ------------------------------------------------------- lazy sibling deps
// Sibling billing modules (store/format/security/mailer/auth) are loaded
// lazily so this file never crashes at require time if one is missing;
// every helper has a safe local fallback.

function tryRequire(path) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(path);
  } catch {
    return null;
  }
}

const wrappedStores = new WeakMap();

/**
 * Wrap the (synchronous) store so every method returns a Promise.
 * Lets callers uniformly `await` and `.catch()` store calls.
 */
function wrapStore(store) {
  if (!store || typeof store !== 'object') return store;
  if (wrappedStores.has(store)) return wrappedStores.get(store);
  const wrapped = {};
  for (const [key, value] of Object.entries(store)) {
    wrapped[key] = typeof value === 'function'
      ? async (...args) => value(...args)
      : value;
  }
  wrappedStores.set(store, wrapped);
  return wrapped;
}

/** Billing store: prefer ctx.store (wired in index.js), else require it. */
function getStore(ctx) {
  if (ctx && ctx.store) return wrapStore(ctx.store);
  const store = tryRequire('./store');
  if (!store) throw new Error('Billing store is not available (src/billing/store.js).');
  return wrapStore(store);
}

function currencyOf(config) {
  return (config && (config.currency || config.currencyCode)) || 'INR';
}

/** Format minor units (paise/cents) for display. Never throws. */
function money(minor, config) {
  const value = Number(minor) || 0;
  const format = tryRequire('./format');
  if (format && typeof format.formatMoney === 'function') {
    try {
      const out = format.formatMoney(value, currencyOf(config));
      if (out) return String(out);
    } catch { /* fall through to local formatting */ }
    try {
      const out = format.formatMoney(value, config);
      if (out) return String(out);
    } catch { /* fall through */ }
  }
  const symbol = currencyOf(config) === 'INR' ? '₹' : `${currencyOf(config)} `;
  return `${symbol}${(value / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Parse "500", "₹1,250.50" etc. into minor units, or null when invalid. */
function parseAmount(input) {
  if (input === null || input === undefined || String(input).trim() === '') return null;
  const format = tryRequire('./format');
  if (format && typeof format.parseAmountToMinor === 'function') {
    try {
      const out = format.parseAmountToMinor(input);
      if (Number.isFinite(out)) return Math.round(out);
    } catch { /* fall through */ }
  }
  const cleaned = String(input).replace(/[₹$€£,\s]/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(parseFloat(cleaned) * 100);
}

/** Human date for display. Never throws. */
function dateText(value) {
  if (!value) return '—';
  const format = tryRequire('./format');
  if (format && typeof format.formatDate === 'function') {
    try {
      const out = format.formatDate(value);
      if (out) return String(out);
    } catch { /* fall through */ }
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

/** Escape markdown that would break panel formatting. */
function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /([\\`*_~|>])/g,
    '\\$1',
  );
}

/** First defined value among camelCase / snake_case row keys. */
function pick(row, ...keys) {
  if (!row) return undefined;
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
}

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/** True when SMTP looks configured (mailer module first, config second). */
function smtpConfigured(config) {
  const mailer = tryRequire('./mailer');
  if (mailer && typeof mailer.isSmtpConfigured === 'function') {
    try {
      return Boolean(mailer.isSmtpConfigured(config));
    } catch { /* fall through */ }
  }
  const smtp = (config && config.smtp) || {};
  return Boolean(smtp.host && (smtp.user || smtp.username));
}

/** config.emailVerification is 'auto' | 'required' | 'off' (or boolean). */
function emailVerificationText(config) {
  const value = config && config.emailVerification;
  if (value === true) return 'On';
  if (!value || value === 'off' || value === false) return 'Off';
  return String(value).charAt(0).toUpperCase() + String(value).slice(1);
}

/** Fire-and-forget audit log; never breaks the calling action. */
async function audit(ctx, text) {
  const auth = tryRequire('./auth');
  if (auth && typeof auth.auditLog === 'function') {
    try {
      await auth.auditLog(ctx, text);
    } catch { /* audit must never fail the action */ }
  }
}

// ------------------------------------------------------------------ panels

/**
 * Admin dashboard: headline billing numbers + config health.
 * @param {{stats?: object, plansCount?: number, config?: object,
 *          smtpConfigured?: boolean}} opts
 *        stats = store.getStats() {users, orders, activeServices,
 *        revenueMinor, pendingTopups}
 */
function buildDashboardPanel({ stats = {}, plansCount, config = {}, smtpConfigured: smtpOk } = {}) {
  const smtp = smtpOk !== undefined ? Boolean(smtpOk) : smtpConfigured(config);
  const upiSet = Boolean(config && (config.upiId || config.upi_id));
  const fields = [
    { name: 'Users', value: String(stats.users ?? 0) },
    { name: 'Revenue', value: money(stats.revenueMinor ?? 0, config) },
    { name: 'Orders', value: String(stats.orders ?? 0) },
    { name: 'Active services', value: String(stats.activeServices ?? 0) },
    { name: 'Pending top-ups', value: String(stats.pendingTopups ?? 0) },
  ];
  if (plansCount !== undefined && plansCount !== null) {
    fields.push({ name: 'Plans', value: String(plansCount) });
  }
  fields.push(
    { name: 'Currency', value: currencyOf(config) },
    { name: 'UPI ID', value: upiSet ? 'Set' : 'Not set' },
    { name: 'SMTP', value: smtp ? 'Configured' : 'Not configured' },
    {
      name: 'Email verification',
      value: emailVerificationText(config),
    },
  );

  return panel({
    title: 'Billing — Admin Dashboard',
    fields,
    buttons: [
      { id: 'bill:admintopups', label: 'Pending top-ups', style: 'primary' },
      { id: 'bill:planlist', label: 'Plans', style: 'secondary' },
      { id: 'bill:admindashboard', label: 'Refresh', style: 'secondary' },
    ],
    footer: 'Admin only · +billing stats · +plan list',
  });
}

/** One-line summary of a plan row (camelCase or snake_case). */
function planLine(plan, config) {
  const id = pick(plan, 'id');
  const name = pick(plan, 'name') || 'Unnamed plan';
  const price = pick(plan, 'priceMinor', 'price_minor') ?? 0;
  const days = pick(plan, 'durationDays', 'duration_days') ?? 30;
  const memory = pick(plan, 'memoryMb', 'memory_mb') ?? 0;
  const cpu = pick(plan, 'cpuPercent', 'cpu_percent') ?? 0;
  const disk = pick(plan, 'diskMb', 'disk_mb') ?? 0;
  const databases = pick(plan, 'databases') ?? 0;
  const backups = pick(plan, 'backups') ?? 0;
  const allocations = pick(plan, 'allocations') ?? 1;
  const eggId = pick(plan, 'eggId', 'egg_id');
  const nestId = pick(plan, 'nestId', 'nest_id');
  const nodeId = pick(plan, 'nodeId', 'node_id');
  const stock = pick(plan, 'stock');
  const active = truthy(pick(plan, 'active', 'isActive') ?? 1);
  const stockText = stock === undefined || stock === null || Number(stock) < 0
    ? 'unlimited'
    : String(stock);
  return [
    `**#${id} ${esc(truncate(name, 60))}** ${active ? '· active' : '· inactive'}`,
    `${money(price, config)} / ${days} days`,
    `RAM ${memory} MB · CPU ${cpu}% · Disk ${disk} MB`,
    `DB ${databases} · Backups ${backups} · Allocations ${allocations}`,
    `Egg ${eggId ?? '—'} · Nest ${nestId ?? '—'} · Node ${nodeId ?? '—'} · Stock ${stockText}`,
  ].join('\n');
}

/**
 * Admin plan list with per-plan edit / toggle / delete buttons.
 * Shows at most 8 plans with buttons (Discord component limits);
 * the rest are counted in the footer note.
 */
function buildPlansAdminPanel(plans, config = {}) {
  const list = Array.isArray(plans) ? plans : [];
  if (list.length === 0) {
    return panel({
      title: 'Plans — Admin',
      body: 'No plans yet. Create the first one:',
      buttons: [
        { id: 'bill:plancreate', label: 'Create plan', style: 'primary' },
        { id: 'bill:admindashboard', label: 'Dashboard', style: 'secondary' },
      ],
      footer: 'Admin only · +plan create',
    });
  }

  const shown = list.slice(0, 8);
  const buttons = [{ id: 'bill:plancreate', label: 'Create plan', style: 'primary' }];
  for (const plan of shown) {
    const id = pick(plan, 'id');
    const active = truthy(pick(plan, 'active', 'isActive') ?? 1);
    buttons.push(
      { id: `bill:planedit:${id}`, label: `Edit #${id}`, style: 'secondary' },
      {
        id: `bill:plantoggle:${id}`,
        label: `${active ? 'Disable' : 'Enable'} #${id}`,
        style: active ? 'secondary' : 'success',
      },
      { id: `bill:plandelete:${id}`, label: `Delete #${id}`, style: 'danger' },
    );
  }
  buttons.push({ id: 'bill:planlist', label: 'Refresh', style: 'secondary' });

  return panel({
    title: 'Plans — Admin',
    body: shown.map((plan) => planLine(plan, config)).join('\n\n'),
    buttons,
    footer: list.length > shown.length
      ? `Showing ${shown.length} of ${list.length} plans · Admin only`
      : `${list.length} plan(s) · Admin only · +plan create`,
  });
}

/**
 * Pending top-up requests with approve / reject buttons.
 * The approve/reject actions themselves live in the
 * billing-interactions handler (store.reviewTopup).
 */
function buildPendingTopupsPanel(topups, config = {}) {
  const list = Array.isArray(topups) ? topups : [];
  if (list.length === 0) {
    return panel({
      title: 'Pending Top-ups',
      body: 'No pending top-up requests. All clear.',
      buttons: [
        { id: 'bill:admintopups', label: 'Refresh', style: 'secondary' },
        { id: 'bill:admindashboard', label: 'Dashboard', style: 'secondary' },
      ],
      footer: 'Admin only',
    });
  }

  const shown = list.slice(0, 5);
  const lines = shown.map((topup) => {
    const id = pick(topup, 'id');
    const userId = pick(topup, 'userId', 'user_id');
    const discordId = pick(topup, 'discordId', 'discord_id');
    const username = pick(topup, 'username');
    const amount = pick(topup, 'amountMinor', 'amount_minor') ?? 0;
    const method = pick(topup, 'method') || 'upi';
    const note = pick(topup, 'note', 'reference', 'utr');
    const created = pick(topup, 'createdAt', 'created_at');
    const who = discordId
      ? `<@${discordId}>`
      : username
        ? esc(username)
        : `user #${userId ?? '?'}`;
    return [
      `**Top-up #${id}** — ${money(amount, config)} · ${esc(method)}`,
      `From ${who}${note ? ` · Ref: \`${esc(truncate(note, 60))}\`` : ''}`,
      created ? `Requested ${dateText(created)}` : null,
    ].filter(Boolean).join('\n');
  });

  const buttons = [];
  for (const topup of shown) {
    const id = pick(topup, 'id');
    buttons.push(
      { id: `bill:topupapprove:${id}`, label: `Approve #${id}`, style: 'success' },
      { id: `bill:topupreject:${id}`, label: `Reject #${id}`, style: 'danger' },
    );
  }
  buttons.push({ id: 'bill:admintopups', label: 'Refresh', style: 'secondary' });

  return panel({
    title: 'Pending Top-ups',
    body: lines.join('\n\n'),
    buttons,
    footer: list.length > shown.length
      ? `Showing ${shown.length} of ${list.length} pending · Admin only`
      : `${list.length} pending · Admin only`,
  });
}

module.exports = {
  buildDashboardPanel,
  buildPendingTopupsPanel,
  buildPlansAdminPanel,
  // Shared helpers for the admin commands / interaction handler.
  getStore,
  money,
  parseAmount,
  dateText,
  esc,
  pick,
  truthy,
  smtpConfigured,
  emailVerificationText,
  audit,
  tryRequire,
  currencyOf,
  planLine,
};
