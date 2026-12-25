'use strict';

/**
 * Billing history commands (hybrid slash + "+" prefix):
 *   orders   [id] [target]   my orders, or one order in detail
 *   invoices [id] [target]   my invoices, or one invoice in detail
 *   services [target]        my services (alias: myservers) + renew buttons
 *
 * Everyone sees only their own data. An admin may pass `target`
 * (a Discord user ID) to view another user's billing history.
 * All three commands require a verified billing account
 * (auth.requireVerified replies with the register/verify panel).
 *
 * The panel builders are also exported (as properties on the command
 * array) so src/handlers/billing-interactions.js can reuse them for
 * the bill:orders / bill:invoices / bill:services buttons.
 *
 * Credit: Its2Pawan
 */

const fs = require('node:fs');
const path = require('node:path');
const { panel, errorPanel, truncate } = require('../components/ui');
const { isAdmin } = require('../utils/permissions');

/** Require a billing module if it exists yet (parallel-built files). */
function loadBilling(name) {
  const file = path.join(__dirname, '..', 'billing', `${name}.js`);
  if (!fs.existsSync(file)) return null;
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(file);
}

const store = loadBilling('store');
const auth = loadBilling('auth');
const format = loadBilling('format');

// ------------------------------------------------------------------ helpers

function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /([\\`*_~|>])/g,
    '\\$1',
  );
}

function currencyOf(ctx) {
  return (ctx && ctx.config && ctx.config.currency) || 'INR';
}

/** Minor units (paise/cents) → display money. Never throws. */
function money(ctx, minor) {
  const value = Number(minor) || 0;
  if (format && typeof format.formatMoney === 'function') {
    try {
      const out = format.formatMoney(value, currencyOf(ctx));
      if (out) return String(out);
    } catch {
      /* fall through */
    }
  }
  return `${currencyOf(ctx)} ${(value / 100).toFixed(2)}`;
}

function dateText(value) {
  if (!value) return '—';
  if (format && typeof format.formatDate === 'function') {
    try {
      const out = format.formatDate(value);
      if (out) return String(out);
    } catch {
      /* fall through */
    }
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function statusText(status) {
  const text = String(status || 'unknown').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Unknown';
}

/** Plan name for a planId, cached per panel build. */
function planNameCache() {
  const cache = new Map();
  return (planId) => {
    if (planId === null || planId === undefined) return null;
    if (!cache.has(planId)) {
      let name = null;
      try {
        const plan = store && store.getPlan ? store.getPlan(planId) : null;
        if (plan && plan.name) name = String(plan.name);
      } catch {
        name = null;
      }
      cache.set(planId, name);
    }
    return cache.get(planId);
  };
}

function navButtons(active) {
  const items = [
    ['bill:orders', 'Orders'],
    ['bill:invoices', 'Invoices'],
    ['bill:services', 'My Services'],
    ['bill:shop', 'Shop'],
    ['bill:wallet', 'Wallet'],
  ];
  return items.map(([id, label]) => ({
    id,
    label,
    style: id === active ? 'primary' : 'secondary',
  }));
}

function ownerNote(ctx, user) {
  if (!user || !ctx || !ctx.user) return undefined;
  if (String(user.discordId) === String(ctx.user.id)) return undefined;
  return `Admin view · ${user.username || 'user'} (<@${user.discordId}>)`;
}

// ------------------------------------------------------------- panel builders

async function buildOrdersPanel(ctx, user) {
  const orders = (await store.listOrders(user.id, 15)) || [];
  const planName = planNameCache();
  const lines = orders.map((order) => {
    const name = planName(order.planId);
    return [
      `**Order #${order.id}**${name ? ` — ${esc(truncate(name, 60))}` : ''}`,
      `${money(ctx, order.amountMinor)} · ${statusText(order.status)} · ${dateText(order.createdAt)}`,
    ].join('\n');
  });
  return panel({
    title: 'My Orders',
    body: lines.length
      ? `${lines.join('\n\n')}\n\nUse \`/orders id:<order id>\` for full details.`
      : 'No orders yet. Pick a plan from the shop to get started.',
    buttons: navButtons('bill:orders'),
    footer: ownerNote(ctx, user) || `${orders.length} order(s) shown · Its2Pawan`,
  });
}

async function buildOrderDetailPanel(ctx, user, orderId) {
  const order =
    store && typeof store.getOrder === 'function'
      ? await store.getOrder(orderId)
      : ((await store.listOrders(user.id, 100)) || []).find(
          (row) => String(row.id) === String(orderId),
        );
  if (!order || String(order.userId) !== String(user.id)) {
    return errorPanel(`Order #${esc(orderId)} was not found on this account.`, 'Order Not Found');
  }
  const planName = planNameCache()(order.planId);
  const invoices = ((await store.listInvoices(user.id, 50)) || []).filter(
    (invoice) => String(invoice.orderId) === String(order.id),
  );
  const services = ((await store.listServices(user.id)) || []).filter(
    (service) => String(service.orderId) === String(order.id),
  );
  const fields = [
    { name: 'Plan', value: planName ? esc(planName) : `Plan #${order.planId ?? '—'}` },
    { name: 'Amount', value: money(ctx, order.amountMinor) },
    { name: 'Status', value: statusText(order.status) },
    { name: 'Ordered', value: dateText(order.createdAt) },
  ];
  if (invoices.length) {
    fields.push({
      name: 'Invoice',
      value: invoices
        .map((invoice) => `#${invoice.id} · ${money(ctx, invoice.amountMinor)} · ${statusText(invoice.status)}`)
        .join('\n'),
    });
  }
  if (services.length) {
    fields.push({
      name: 'Service',
      value: services
        .map(
          (service) =>
            `#${service.id} ${esc(service.serverName || 'server')} · ${statusText(service.status)} · expires ${dateText(service.expiresAt)}`,
        )
        .join('\n'),
    });
  }
  return panel({
    title: `Order #${order.id}`,
    fields,
    buttons: navButtons('bill:orders'),
    footer: ownerNote(ctx, user),
  });
}

async function buildInvoicesPanel(ctx, user) {
  const invoices = (await store.listInvoices(user.id, 15)) || [];
  const lines = invoices.map((invoice) =>
    [
      `**Invoice #${invoice.id}**${invoice.orderId ? ` — order #${invoice.orderId}` : ''}`,
      `${money(ctx, invoice.amountMinor)} · ${statusText(invoice.status)} · ${dateText(invoice.createdAt)}` +
        (invoice.paidAt ? ` · paid ${dateText(invoice.paidAt)}` : ''),
    ].join('\n'),
  );
  return panel({
    title: 'My Invoices',
    body: lines.length
      ? `${lines.join('\n\n')}\n\nUse \`/invoices id:<invoice id>\` for full details.`
      : 'No invoices yet. Invoices appear here after you buy or renew a plan.',
    buttons: navButtons('bill:invoices'),
    footer: ownerNote(ctx, user) || `${invoices.length} invoice(s) shown · Its2Pawan`,
  });
}

async function buildInvoiceDetailPanel(ctx, user, invoiceId) {
  const invoice = await store.getInvoice(invoiceId);
  if (!invoice || String(invoice.userId) !== String(user.id)) {
    return errorPanel(
      `Invoice #${esc(invoiceId)} was not found on this account.`,
      'Invoice Not Found',
    );
  }
  const fields = [
    { name: 'Amount', value: money(ctx, invoice.amountMinor) },
    { name: 'Status', value: statusText(invoice.status) },
    { name: 'Issued', value: dateText(invoice.createdAt) },
  ];
  if (invoice.orderId) fields.push({ name: 'Order', value: `#${invoice.orderId}` });
  if (invoice.paidAt) fields.push({ name: 'Paid', value: dateText(invoice.paidAt) });
  return panel({
    title: `Invoice #${invoice.id}`,
    fields,
    buttons: navButtons('bill:invoices'),
    footer: ownerNote(ctx, user),
  });
}

async function buildServicesPanel(ctx, user) {
  const services = (await store.listServices(user.id)) || [];
  const planName = planNameCache();
  const panelUrl = String((ctx && ctx.config && ctx.config.panelUrl) || '').replace(/\/+$/, '');
  const shown = services.slice(0, 8);

  const lines = shown.map((service) => {
    const name = planName(service.planId);
    const expires = service.expiresAt ? new Date(service.expiresAt).getTime() : null;
    let expiryNote = '';
    if (expires && !Number.isNaN(expires)) {
      const days = Math.ceil((expires - Date.now()) / 86400000);
      expiryNote =
        days < 0 ? ` · expired ${Math.abs(days)} day(s) ago` : ` · ${days} day(s) left`;
    }
    const link =
      panelUrl && service.pteroIdentifier
        ? `\n[Open in panel](${panelUrl}/server/${encodeURIComponent(service.pteroIdentifier)})`
        : panelUrl
          ? `\n[Open panel](${panelUrl})`
          : '';
    return [
      `**#${service.id} ${esc(truncate(service.serverName || 'Server', 60))}**` +
        (name ? ` — ${esc(truncate(name, 60))}` : ''),
      `${statusText(service.status)} · expires ${dateText(service.expiresAt)}${expiryNote}`,
      service.pteroIdentifier ? `\`${esc(service.pteroIdentifier)}\`` : null,
    ]
      .filter(Boolean)
      .join('\n') + link;
  });

  const renewable = shown.filter(
    (service) => !['deleted', 'cancelled', 'canceled', 'refunded'].includes(
      String(service.status || '').toLowerCase(),
    ),
  );
  const buttons = renewable.map((service) => ({
    id: `bill:renew:${service.id}`,
    label: truncate(`Renew #${service.id}`, 80),
    style: 'success',
  }));
  buttons.push(...navButtons('bill:services'));

  return panel({
    title: 'My Services',
    body: lines.length
      ? lines.join('\n\n')
      : 'No services yet. Buy a plan from the shop and your server will appear here.',
    buttons,
    footer:
      ownerNote(ctx, user) ||
      (services.length > shown.length
        ? `Showing ${shown.length} of ${services.length} services · Its2Pawan`
        : `${services.length} service(s) · Its2Pawan`),
  });
}

// ------------------------------------------------------------------ targeting

/**
 * Resolve whose billing data to show.
 * Returns the billing user row, or null when a reply was already sent
 * (not verified / not an admin / target not registered).
 */
async function resolveTargetUser(ctx) {
  if (!store || !auth) {
    await ctx.reply(errorPanel('Billing is not available yet. Please try again later.'));
    return null;
  }

  let target = null;
  try {
    target = ctx.options && ctx.options.getString ? ctx.options.getString('target') : null;
  } catch {
    target = null;
  }
  if (!target && ctx.args && ctx.args.length > 1) target = ctx.args[1];
  target = target ? String(target).replace(/[<@!>]/g, '').trim() : null;

  // Prefix form: a long numeric first argument is a Discord ID, not a row ID.
  if (!target && ctx.source === 'prefix' && ctx.args && /^\d{15,}$/.test(String(ctx.args[0] || ''))) {
    target = String(ctx.args[0]);
  }

  const selfId = ctx.user && String(ctx.user.id);
  if (target && target !== selfId) {
    if (!isAdmin(ctx.member, selfId, ctx.config)) {
      await ctx.reply(
        errorPanel('You can only view your own billing data.', 'Access Denied'),
      );
      return null;
    }
    const user = await store.getUserByDiscord(target);
    if (!user) {
      await ctx.reply(
        errorPanel(`No billing account found for <@${esc(target)}>.`, 'User Not Found'),
      );
      return null;
    }
    return user;
  }

  // Own data: must be registered + verified (replies itself when not).
  const user = await auth.requireVerified(ctx);
  return user || null;
}

function idOption(ctx) {
  let id = null;
  try {
    id = ctx.options && ctx.options.getInteger ? ctx.options.getInteger('id') : null;
  } catch {
    id = null;
  }
  if ((id === null || id === undefined) && ctx.args && ctx.args[0] !== undefined) {
    // A 15+ digit prefix argument was already treated as a target ID.
    if (!/^\d{15,}$/.test(String(ctx.args[0]))) id = parseInt(ctx.args[0], 10);
  }
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ------------------------------------------------------------------- commands

const targetOption = {
  name: 'target',
  type: 'string',
  description: 'Admin only: Discord user ID whose billing data to view',
  required: false,
};

async function run(ctx, build) {
  try {
    const user = await resolveTargetUser(ctx);
    if (!user) return;
    await ctx.reply(await build(user));
  } catch (err) {
    await ctx.reply(
      errorPanel(truncate(`Something went wrong: ${(err && err.message) || err}`, 500)),
    );
  }
}

const ordersCommand = {
  name: 'orders',
  description: 'View your orders (add an id for order details)',
  aliases: ['order'],
  options: [
    { name: 'id', type: 'integer', description: 'Order ID to view in detail', required: false },
    targetOption,
  ],
  async execute(ctx) {
    const id = idOption(ctx);
    await run(ctx, (user) =>
      id ? buildOrderDetailPanel(ctx, user, id) : buildOrdersPanel(ctx, user),
    );
  },
};

const invoicesCommand = {
  name: 'invoices',
  description: 'View your invoices (add an id for invoice details)',
  aliases: ['invoice', 'bills'],
  options: [
    { name: 'id', type: 'integer', description: 'Invoice ID to view in detail', required: false },
    targetOption,
  ],
  async execute(ctx) {
    const id = idOption(ctx);
    await run(ctx, (user) =>
      id ? buildInvoiceDetailPanel(ctx, user, id) : buildInvoicesPanel(ctx, user),
    );
  },
};

const servicesCommand = {
  name: 'services',
  description: 'View your services, expiry dates and renew buttons',
  aliases: ['myservers', 'myservices'],
  options: [targetOption],
  async execute(ctx) {
    await run(ctx, (user) => buildServicesPanel(ctx, user));
  },
};

const commands = [ordersCommand, invoicesCommand, servicesCommand];

// Panel builders for the billing interaction handler (bill:orders etc.).
commands.buildOrdersPanel = buildOrdersPanel;
commands.buildOrderDetailPanel = buildOrderDetailPanel;
commands.buildInvoicesPanel = buildInvoicesPanel;
commands.buildInvoiceDetailPanel = buildInvoiceDetailPanel;
commands.buildServicesPanel = buildServicesPanel;
commands.resolveTargetUser = resolveTargetUser;

module.exports = commands;
