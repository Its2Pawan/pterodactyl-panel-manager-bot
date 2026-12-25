'use strict';

/**
 * /billing — billing administration (admin-only).
 *
 *   /billing action:stats
 *   /billing action:users
 *   /billing action:user        target:<discordId>
 *   /billing action:balance     target:<discordId> amount:<500> mode:add|remove|set [note]
 *   /billing action:redeem      amount:<500> [uses:<n>] [id:<expiryDays>]
 *   /billing action:redeem                              (list codes)
 *   /billing action:topups
 *   /billing action:smtp        [target:<test email>]
 *   /billing action:refund      id:<serviceId>
 *   /billing action:suspenduser target:<discordId>
 *   /billing action:gateways            gateway config status (keys hidden)
 *   /billing action:currency            list currencies (default INR | ₹)
 *   /billing action:currency target:USD amount:84 mode:set note:$
 *   /billing action:currency target:USD mode:default|enable|disable
 *
 *   +billing stats | users | user <id> | balance <id> <amount> <add|remove|set> [note]
 *   +billing redeem <amount> [maxUses] [expiryDays] | +billing redeem list
 *   +billing topups | smtp [email] | refund <serviceId> [delete] | suspenduser <id>
 *
 * Top-up approve/reject buttons (bill:topupapprove:<id> /
 * bill:topupreject:<id>) are rendered here; the actions themselves
 * are handled by the billing-interactions handler via
 * store.reviewTopup.
 *
 * Exports for the billing-interactions handler:
 *   doRefund(ctx, serviceId, deleteServer)
 *   toggleUserSuspend(ctx, userId)
 *
 * Credit: Its2Pawan
 */

const { panel, errorPanel, successPanel, confirmPanel, truncate, codeBlock } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');
const {
  buildDashboardPanel,
  buildPendingTopupsPanel,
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
} = require('../billing/admin-panels');

const ACTIONS = [
  'stats', 'users', 'user', 'balance', 'redeem',
  'topups', 'smtp', 'refund', 'suspenduser', 'gateways', 'currency',
];
const ACTION_ALIASES = {
  dashboard: 'stats', suspend: 'suspenduser', topup: 'topups',
  gateway: 'gateways', currencies: 'currency', curr: 'currency',
};

const gatewaysMod = require('../billing/gateways');
const currencyMod = require('../billing/currency');
const paymentPanels = require('../billing/payment-panels');

/** Admin: gateway configuration status. Keys are never shown. */
async function showGateways(ctx) {
  await ctx.reply(paymentPanels.buildGatewayAdminPanel({
    statuses: gatewaysMod.gatewayStatus(),
  }));
}

/**
 * Admin: currency list / set rate / default / enable / disable.
 * Prefix: +billing currency | set USD 84 $ | default USD | enable USD
 * Slash:  action:currency target:USD amount:84 mode:set note:$
 */
async function manageCurrency(ctx, { args, fromPrefix, target, amount, mode, note }) {
  currencyMod.ensureCurrencies();
  let verb = 'list';
  let code = null;
  let rate = null;
  let symbol = null;
  if (fromPrefix) {
    verb = String(args[1] || 'list').toLowerCase();
    if (['set', 'default', 'enable', 'disable'].includes(verb)) {
      code = String(args[2] || '').toUpperCase() || null;
      rate = args[3] !== undefined ? Number(args[3]) : null;
      symbol = args[4] || null;
    } else {
      verb = 'list';
    }
  } else {
    verb = String(mode || 'list').toLowerCase();
    code = target ? String(target).toUpperCase() : null;
    rate = amount !== null && amount !== undefined ? Number(amount) : null;
    symbol = note || null;
    if (!['set', 'default', 'enable', 'disable'].includes(verb)) verb = 'list';
  }

  if (verb === 'list') {
    await ctx.reply(paymentPanels.buildCurrencyAdminPanel({
      currencies: currencyMod.listCurrencies(),
    }));
    return;
  }
  if (!code || !/^[A-Z]{3}$/.test(code)) {
    await ctx.reply(errorPanel(
      'Give a 3-letter currency code, e.g. `+billing currency set USD 84 $` or `+billing currency default INR`.',
      'Billing — Currency',
    ));
    return;
  }
  if (verb === 'set') {
    if (!Number.isFinite(rate) || rate <= 0) {
      await ctx.reply(errorPanel(
        'Rate must be the INR value of 1 unit, e.g. USD 84 means $1 = ₹84.',
        'Billing — Currency',
      ));
      return;
    }
    const existing = currencyMod.getCurrency(code);
    currencyMod.upsertCurrency({
      code,
      symbol: symbol || (existing && existing.symbol) || code,
      rateToInr: rate,
      decimals: existing ? existing.decimals : (code === 'JPY' ? 0 : 2),
      enabled: true,
    });
  } else if (verb === 'default') {
    currencyMod.setDefaultCurrency(code);
  } else if (verb === 'enable' || verb === 'disable') {
    currencyMod.setCurrencyEnabled(code, verb === 'enable');
  }
  await ctx.reply(paymentPanels.buildCurrencyAdminPanel({
    currencies: currencyMod.listCurrencies(),
  }));
}

/** Extract a Discord ID from a mention / raw ID string. */
function discordIdOf(target) {
  if (!target) return null;
  const match = String(target).match(/\d{5,25}/);
  return match ? match[0] : null;
}

/** Find a local user by Discord ID (mention ok) or local numeric ID. */
async function findUser(store, target) {
  const discordId = discordIdOf(target);
  if (discordId) {
    const byDiscord = await store.getUserByDiscord(discordId);
    if (byDiscord) return byDiscord;
  }
  const numeric = parseInt(String(target || '').trim(), 10);
  if (Number.isInteger(numeric) && numeric > 0 && String(numeric) === String(target).trim()) {
    const byId = await store.getUserById(numeric);
    if (byId) return byId;
  }
  return null;
}

function userLabel(user) {
  const discordId = pick(user, 'discordId', 'discord_id');
  const username = pick(user, 'username');
  if (discordId) return `<@${discordId}>`;
  return username ? esc(username) : `user #${pick(user, 'id')}`;
}

/** Best-effort DM to a Discord user; returns true when sent. */
async function dmUser(ctx, discordId, payload) {
  if (!discordId || !ctx.client || !ctx.client.users) return false;
  try {
    const discordUser = await ctx.client.users.fetch(String(discordId));
    if (!discordUser) return false;
    await discordUser.send(payload);
    return true;
  } catch {
    return false;
  }
}

function walletBalance(wallet) {
  return pick(wallet, 'balanceMinor', 'balance_minor', 'balance') ?? 0;
}

async function servicesOfUser(store, userId) {
  const services = await store.listAllServices(500);
  return (Array.isArray(services) ? services : []).filter(
    (service) => Number(pick(service, 'userId', 'user_id')) === Number(userId),
  );
}

// --------------------------------------------------------------- sub-actions

async function showStats(ctx, store) {
  const [stats, plans] = await Promise.all([
    store.getStats(),
    store.listPlans({}).catch(() => []),
  ]);
  await ctx.reply(buildDashboardPanel({
    stats,
    plansCount: Array.isArray(plans) ? plans.length : 0,
    config: ctx.config,
    smtpConfigured: smtpConfigured(ctx.config),
  }));
}

async function showUsers(ctx, store) {
  const users = await store.listUsers(20);
  const list = Array.isArray(users) ? users : [];
  if (list.length === 0) {
    await ctx.reply(panel({
      title: 'Billing Users',
      body: 'No registered users yet.',
      footer: 'Admin only',
    }));
    return;
  }
  const lines = list.map((user) => {
    const id = pick(user, 'id');
    const verified = truthy(pick(user, 'emailVerified', 'email_verified'));
    const suspended = truthy(pick(user, 'suspended'));
    return `**#${id}** ${userLabel(user)}${pick(user, 'username') ? ` · ${esc(pick(user, 'username'))}` : ''}`
      + `${verified ? ' · email verified' : ''}${suspended ? ' · **suspended**' : ''}`;
  });
  await ctx.reply(panel({
    title: 'Billing Users',
    body: lines.join('\n'),
    footer: `Latest ${list.length} · details: +billing user <discordId>`,
  }));
}

async function showUser(ctx, store, target) {
  if (!target) {
    await ctx.reply(errorPanel('Give a Discord ID, e.g. `+billing user 123456789012345678`.', 'Billing — Usage'));
    return;
  }
  const user = await findUser(store, target);
  if (!user) {
    await ctx.reply(errorPanel(`No registered user found for \`${truncate(target, 40)}\`. They need to register first.`, 'User Not Found'));
    return;
  }
  const userId = pick(user, 'id');
  const [wallet, orders, services] = await Promise.all([
    store.getWallet(userId).catch(() => null),
    store.listAllOrders(500).catch(() => []),
    servicesOfUser(store, userId).catch(() => []),
  ]);
  const orderCount = (Array.isArray(orders) ? orders : [])
    .filter((order) => Number(pick(order, 'userId', 'user_id')) === Number(userId)).length;
  const activeServices = services.filter(
    (service) => pick(service, 'status') === 'active',
  ).length;
  const suspended = truthy(pick(user, 'suspended'));

  const serviceLines = services.slice(0, 8).map((service) => {
    const expires = pick(service, 'expiresAt', 'expires_at');
    return `• Service #${pick(service, 'id')} · ${esc(pick(service, 'serverName', 'server_name') || 'server')}`
      + ` · ${esc(pick(service, 'status') || 'unknown')}`
      + `${expires ? ` · expires ${dateText(expires)}` : ''}`;
  });

  await ctx.reply(panel({
    title: `Billing User #${userId}`,
    body: serviceLines.length > 0 ? `**Services**\n${serviceLines.join('\n')}` : 'No services.',
    fields: [
      { name: 'Discord', value: userLabel(user) },
      { name: 'Username', value: esc(pick(user, 'username') || '—') },
      { name: 'Email', value: esc(pick(user, 'email') || '—') },
      {
        name: 'Verified',
        value: [
          truthy(pick(user, 'emailVerified', 'email_verified')) ? 'email' : null,
          truthy(pick(user, 'dmVerified', 'dm_verified')) ? 'DM' : null,
        ].filter(Boolean).join(' + ') || 'No',
      },
      { name: 'Wallet balance', value: money(walletBalance(wallet), ctx.config) },
      { name: 'Orders', value: String(orderCount) },
      { name: 'Services', value: `${services.length} (${activeServices} active)` },
      { name: 'Suspended', value: suspended ? 'Yes' : 'No' },
      { name: 'Registered', value: dateText(pick(user, 'createdAt', 'created_at')) },
    ],
    buttons: [{
      id: `bill:usersuspend:${userId}`,
      label: suspended ? 'Unsuspend user' : 'Suspend user',
      style: suspended ? 'success' : 'danger',
    }],
    footer: 'Admin only',
  }));
}

async function adjustUserBalance(ctx, store, { target, amount, mode, note }) {
  if (!target || !amount) {
    await ctx.reply(errorPanel(
      'Usage: `+billing balance <discordId> <amount> <add|remove|set> [note]`\nExample: `+billing balance 123456789012345678 500 add Bonus`',
      'Billing — Usage',
    ));
    return;
  }
  const cleanMode = String(mode || 'add').trim().toLowerCase();
  if (!['add', 'remove', 'set'].includes(cleanMode)) {
    await ctx.reply(errorPanel('Mode must be `add`, `remove` or `set`.', 'Billing — Usage'));
    return;
  }
  const amountMinor = parseAmount(amount);
  if (amountMinor === null || amountMinor < 0 || (cleanMode !== 'set' && amountMinor === 0)) {
    await ctx.reply(errorPanel('Amount must be more than 0, e.g. `500` or `99.50`.', 'Billing — Usage'));
    return;
  }

  const user = await findUser(store, target);
  if (!user) {
    await ctx.reply(errorPanel(
      `No registered user found for \`${truncate(target, 40)}\`. Ask them to register first, then adjust their balance.`,
      'User Not Found',
    ));
    return;
  }
  const userId = pick(user, 'id');
  await store.ensureWallet(userId).catch(() => null);

  const description = note
    ? `Admin ${cleanMode}: ${truncate(note, 200)}`
    : `Admin balance ${cleanMode}`;
  const meta = { type: 'admin_adjust', description, ref: null, by: String(ctx.user.id) };

  let wallet;
  if (cleanMode === 'set') {
    wallet = await store.setBalance(userId, amountMinor, meta);
  } else {
    const delta = cleanMode === 'add' ? amountMinor : -amountMinor;
    wallet = await store.adjustBalance(userId, delta, meta);
  }
  if (!wallet || walletBalance(wallet) === undefined) {
    wallet = await store.getWallet(userId).catch(() => null);
  }
  const newBalance = walletBalance(wallet);

  await audit(
    ctx,
    `Balance ${cleanMode} ${money(amountMinor, ctx.config)} for user #${userId} (${userLabel(user)}) by <@${ctx.user.id}>${note ? ` — ${truncate(note, 120)}` : ''}; new balance ${money(newBalance, ctx.config)}`,
  );

  const discordId = pick(user, 'discordId', 'discord_id');
  const notified = await dmUser(ctx, discordId, panel({
    title: 'Wallet Updated',
    body: cleanMode === 'set'
      ? `An admin set your wallet balance to **${money(newBalance, ctx.config)}**.${note ? `\nNote: ${esc(note)}` : ''}`
      : `An admin ${cleanMode === 'add' ? 'added' : 'removed'} **${money(amountMinor, ctx.config)}** ${cleanMode === 'add' ? 'to' : 'from'} your wallet.${note ? `\nNote: ${esc(note)}` : ''}\nNew balance: **${money(newBalance, ctx.config)}**`,
    footer: 'Billing',
  }));

  await ctx.reply(successPanel(
    `${cleanMode === 'set' ? 'Set' : cleanMode === 'add' ? 'Added' : 'Removed'} **${money(amountMinor, ctx.config)}** ${cleanMode === 'set' ? 'as the balance of' : cleanMode === 'add' ? 'to' : 'from'} ${userLabel(user)} (user #${userId}).\nNew balance: **${money(newBalance, ctx.config)}**${notified ? '\nUser notified by DM.' : ''}`,
    'Balance Updated',
  ));
}

async function redeemCodes(ctx, store, { amount, uses, expiryDays }) {
  const wantsList = !amount || String(amount).trim().toLowerCase() === 'list';
  if (wantsList) {
    const codes = await store.listRedeemCodes();
    const list = Array.isArray(codes) ? codes : [];
    if (list.length === 0) {
      await ctx.reply(panel({
        title: 'Redeem Codes',
        body: 'No redeem codes yet.\nCreate one: `+billing redeem 500 10 30` (amount, max uses, expiry days).',
        footer: 'Admin only',
      }));
      return;
    }
    const lines = list.slice(0, 15).map((row) => {
      const code = pick(row, 'code');
      const value = pick(row, 'amountMinor', 'amount_minor') ?? 0;
      const used = pick(row, 'uses', 'usedCount', 'used_count') ?? 0;
      const maxUses = pick(row, 'maxUses', 'max_uses') ?? 1;
      const expires = pick(row, 'expiresAt', 'expires_at');
      const active = truthy(pick(row, 'active') ?? 1);
      return `\`${esc(code)}\` · ${money(value, ctx.config)} · ${used}/${maxUses} used`
        + `${expires ? ` · expires ${dateText(expires)}` : ''}${active ? '' : ' · inactive'}`;
    });
    await ctx.reply(panel({
      title: 'Redeem Codes',
      body: lines.join('\n'),
      footer: `${list.length} code(s) · Admin only`,
    }));
    return;
  }

  const amountMinor = parseAmount(amount);
  if (amountMinor === null || amountMinor <= 0) {
    await ctx.reply(errorPanel('Amount must be more than 0, e.g. `+billing redeem 500 10 30`.', 'Billing — Usage'));
    return;
  }
  const maxUses = Number.isInteger(uses) && uses > 0 ? uses : 1;
  const days = Number.isInteger(expiryDays) && expiryDays > 0 ? expiryDays : null;
  const expiresAt = days
    ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
    : null;

  const security = tryRequire('../billing/security');
  let code = null;
  if (security && typeof security.generateCode === 'function') {
    try {
      code = security.generateCode();
    } catch { code = null; }
  }
  if (!code) {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    code = Array.from({ length: 12 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  }

  const created = await store.createRedeemCode({
    code: String(code),
    amountMinor,
    maxUses,
    expiresAt,
    createdBy: String(ctx.user.id),
  });
  const finalCode = (created && pick(created, 'code')) || String(code);

  await audit(
    ctx,
    `Redeem code ${finalCode} created by <@${ctx.user.id}> (${money(amountMinor, ctx.config)}, ${maxUses} uses${days ? `, ${days}d expiry` : ''})`,
  );
  await ctx.reply(successPanel(
    `Redeem code created:\n${codeBlock(finalCode)}\nValue: **${money(amountMinor, ctx.config)}** · Max uses: **${maxUses}**${expiresAt ? ` · Expires: **${dateText(expiresAt)}**` : ' · No expiry'}`,
    'Redeem Code Created',
  ));
}

async function smtpStatus(ctx, target) {
  const config = ctx.config || {};
  const smtp = config.smtp || {};
  const configured = smtpConfigured(config);
  const mailer = tryRequire('../billing/mailer');

  let verifyText = 'Not tested';
  if (configured && mailer && typeof mailer.verifySmtp === 'function') {
    try {
      const result = await mailer.verifySmtp(config);
      verifyText = result === false ? 'Failed' : 'OK — connection verified';
    } catch (err) {
      verifyText = `Failed — ${truncate(err.message, 160)}`;
    }
  } else if (!configured) {
    verifyText = 'Skipped — SMTP is not configured';
  }

  let testText = null;
  const testEmail = target && String(target).includes('@') ? String(target).trim() : null;
  if (testEmail) {
    if (configured && mailer && typeof mailer.sendOtpEmail === 'function') {
      try {
        await mailer.sendOtpEmail(config, {
          to: testEmail,
          username: 'Admin test',
          code: '000000',
        });
        testText = `Test email sent to ${esc(testEmail)} (code 000000 — test only, not a real OTP).`;
      } catch (err) {
        testText = `Test email failed — ${truncate(err.message, 160)}`;
      }
    } else {
      testText = 'Test email skipped — SMTP is not configured.';
    }
  }

  await ctx.reply(panel({
    title: 'SMTP Status',
    body: testText || undefined,
    fields: [
      { name: 'Configured', value: configured ? 'Yes' : 'No' },
      { name: 'Host', value: esc(smtp.host || '—') },
      { name: 'Port', value: smtp.port ? String(smtp.port) : '—' },
      { name: 'Secure', value: smtp.secure ? 'Yes' : 'No' },
      { name: 'User', value: esc(smtp.user || smtp.username || '—') },
      { name: 'From', value: esc(smtp.from || '—') },
      { name: 'Password', value: smtp.pass || smtp.password ? 'Set (hidden)' : 'Not set' },
      { name: 'Verify test', value: verifyText },
      { name: 'Email verification', value: emailVerificationText(config) },
    ],
    footer: 'Admin only · test: +billing smtp you@example.com',
  }));
}

async function askRefund(ctx, store, serviceId) {
  if (!Number.isInteger(serviceId) || serviceId <= 0) {
    await ctx.reply(errorPanel('Give a service ID, e.g. `+billing refund 12` or `+billing refund 12 delete`.', 'Billing — Usage'));
    return;
  }
  const service = await store.getService(serviceId);
  if (!service) {
    await ctx.reply(errorPanel(`Service #${serviceId} was not found.`, 'Refund'));
    return;
  }
  const status = pick(service, 'status');
  if (status === 'refunded' || status === 'cancelled') {
    await ctx.reply(errorPanel(`Service #${serviceId} is already ${status}; nothing to refund.`, 'Refund'));
    return;
  }
  const amountMinor = await refundAmount(store, service);
  const owner = await store.getUserById(pick(service, 'userId', 'user_id')).catch(() => null);

  await ctx.reply(panel({
    title: 'Refund Service?',
    body: [
      `Refund **${money(amountMinor, ctx.config)}** to ${owner ? userLabel(owner) : `user #${pick(service, 'userId', 'user_id')}`} for service **#${serviceId}** (${esc(pick(service, 'serverName', 'server_name') || 'server')}, ${esc(status || 'unknown')})?`,
      'The order will be marked refunded and the service cancelled.',
      'Choose whether the Pterodactyl server is deleted or only suspended.',
    ].join('\n'),
    buttons: [
      { id: `bill:refundconfirm:${serviceId}:0`, label: 'Refund + suspend server', style: 'primary' },
      { id: `bill:refundconfirm:${serviceId}:1`, label: 'Refund + delete server', style: 'danger' },
      { id: 'bill:admindashboard', label: 'Cancel', style: 'secondary' },
    ],
    footer: 'Admin only',
  }));
}

/** Refund value: order amount first, then plan price. */
async function refundAmount(store, service) {
  const orderId = pick(service, 'orderId', 'order_id');
  if (orderId) {
    const order = await store.getOrder(orderId).catch(() => null);
    const amount = order && pick(order, 'amountMinor', 'amount_minor');
    if (amount) return Number(amount);
  }
  const planId = pick(service, 'planId', 'plan_id');
  if (planId) {
    const plan = await store.getPlan(planId).catch(() => null);
    const price = plan && pick(plan, 'priceMinor', 'price_minor');
    if (price) return Number(price);
  }
  return Number(pick(service, 'priceMinor', 'price_minor') || 0);
}

/**
 * Execute a refund (called by the billing-interactions handler for
 * bill:refundconfirm:<serviceId>:<delete0/1>, and directly usable).
 * Credits the owner, marks order refunded + service cancelled, and
 * suspends or deletes the Pterodactyl server. Replies via ctx.reply
 * when available and returns a result object.
 */
async function doRefund(ctx, serviceId, deleteServer) {
  const store = getStore(ctx);
  const service = await store.getService(serviceId);
  if (!service) throw new Error(`Service #${serviceId} was not found.`);
  const status = pick(service, 'status');
  if (status === 'refunded' || status === 'cancelled') {
    throw new Error(`Service #${serviceId} is already ${status}; nothing to refund.`);
  }

  const userId = pick(service, 'userId', 'user_id');
  const amountMinor = await refundAmount(store, service);
  await store.ensureWallet(userId).catch(() => null);
  if (amountMinor > 0) {
    await store.adjustBalance(userId, amountMinor, {
      type: 'refund',
      description: `Refund for service #${serviceId}`,
      ref: `service:${serviceId}`,
      by: ctx.user ? String(ctx.user.id) : null,
    });
  }

  const orderId = pick(service, 'orderId', 'order_id');
  if (orderId && typeof store.updateOrder === 'function') {
    await Promise.resolve(store.updateOrder(orderId, { status: 'refunded' })).catch(() => null);
  }
  if (orderId && typeof store.getInvoiceByOrder === 'function' && typeof store.updateInvoice === 'function') {
    try {
      const invoice = await store.getInvoiceByOrder(orderId);
      if (invoice) await store.updateInvoice(invoice.id, { status: 'refunded' });
    } catch (_) { /* invoice marking is best-effort */ }
  }
  await store.updateService(serviceId, { status: 'cancelled' });

  const appId = pick(service, 'pteroServerId', 'ptero_server_id', 'serverAppId', 'appId');
  let serverAction = 'none';
  if (appId && ctx.ptero) {
    try {
      if (deleteServer && typeof ctx.ptero.deleteServer === 'function') {
        await ctx.ptero.deleteServer(appId);
        serverAction = 'deleted';
      } else if (typeof ctx.ptero.suspendServer === 'function') {
        await ctx.ptero.suspendServer(appId);
        serverAction = 'suspended';
      }
    } catch {
      serverAction = 'failed';
    }
  }

  const owner = await store.getUserById(userId).catch(() => null);
  await audit(
    ctx,
    `Refund ${money(amountMinor, ctx.config)} for service #${serviceId} to user #${userId} by <@${ctx.user ? ctx.user.id : '?'}>; server ${serverAction}`,
  );
  if (owner) {
    await dmUser(ctx, pick(owner, 'discordId', 'discord_id'), panel({
      title: 'Refund Processed',
      body: `**${money(amountMinor, ctx.config)}** was refunded to your wallet for service #${serviceId}. The service has been cancelled.`,
      footer: 'Billing',
    }));
  }

  const result = { ok: true, serviceId, userId, amountMinor, serverAction };
  if (ctx && typeof ctx.reply === 'function') {
    await ctx.reply(successPanel(
      `Refunded **${money(amountMinor, ctx.config)}** to ${owner ? userLabel(owner) : `user #${userId}`} for service **#${serviceId}**.\nOrder marked refunded, service cancelled, server ${serverAction}.`,
      'Refund Done',
    ));
  }
  return result;
}

/**
 * Toggle a user's suspended flag and suspend/unsuspend their
 * Pterodactyl servers. Called for bill:usersuspend:<userId> and by
 * the suspenduser action. Replies via ctx.reply when available.
 */
async function toggleUserSuspend(ctx, userId) {
  const store = getStore(ctx);
  const user = await store.getUserById(userId);
  if (!user) throw new Error(`User #${userId} was not found.`);

  const suspended = !truthy(pick(user, 'suspended'));
  await store.updateUser(userId, { suspended });

  const services = await servicesOfUser(store, userId).catch(() => []);
  let touched = 0;
  for (const service of services) {
    const appId = pick(service, 'pteroServerId', 'ptero_server_id', 'serverAppId', 'appId');
    if (!appId || !ctx.ptero) continue;
    try {
      if (suspended && typeof ctx.ptero.suspendServer === 'function') {
        await ctx.ptero.suspendServer(appId);
        touched += 1;
      } else if (!suspended && typeof ctx.ptero.unsuspendServer === 'function') {
        await ctx.ptero.unsuspendServer(appId);
        touched += 1;
      }
    } catch { /* one bad server must not stop the rest */ }
  }

  await audit(
    ctx,
    `User #${userId} (${userLabel(user)}) ${suspended ? 'suspended' : 'unsuspended'} by <@${ctx.user ? ctx.user.id : '?'}>; ${touched} server(s) ${suspended ? 'suspended' : 'unsuspended'}`,
  );

  const result = { ok: true, userId, suspended, serversTouched: touched };
  if (ctx && typeof ctx.reply === 'function') {
    await ctx.reply(successPanel(
      `${userLabel(user)} (user #${userId}) is now **${suspended ? 'suspended' : 'unsuspended'}**.\n${touched} server(s) ${suspended ? 'suspended' : 'unsuspended'} on the panel.`,
      suspended ? 'User Suspended' : 'User Unsuspended',
    ));
  }
  return result;
}

// ------------------------------------------------------------------- command

const billingCommand = {
  name: 'billing',
  description: 'Admin: billing dashboard, balances, gateways, currencies, top-ups, refunds',
  aliases: ['dashboard', 'badmin'],
  options: [
    { name: 'action', type: 'string', description: 'stats | users | balance | redeem | topups | smtp | refund | gateways | currency', required: false },
    { name: 'target', type: 'string', description: 'Discord ID / mention, test email (smtp), or currency code (currency)', required: false },
    { name: 'amount', type: 'string', description: 'Amount, or INR rate for currency set (USD 84)', required: false },
    { name: 'mode', type: 'string', description: 'add | remove | set (balance) · set | default | enable | disable (currency)', required: false },
    { name: 'id', type: 'integer', description: 'Service ID (refund) or expiry days (redeem)', required: false },
    { name: 'uses', type: 'integer', description: 'Max uses (redeem code)', required: false },
    { name: 'note', type: 'string', description: 'Note shown in the transaction log / DM', required: false },
  ],

  async execute(ctx) {
    if (!assertAdmin(ctx)) return;
    const store = getStore(ctx);
    const args = Array.isArray(ctx.args) ? ctx.args : [];
    const fromPrefix = args.length > 0;

    let action = String(
      (fromPrefix ? args[0] : ctx.options.getString('action')) || 'stats',
    ).trim().toLowerCase();
    action = ACTION_ALIASES[action] || action;

    if (!ACTIONS.includes(action)) {
      await ctx.reply(errorPanel(
        `Unknown action \`${truncate(action, 40)}\`. Use one of: ${ACTIONS.map((a) => `\`${a}\``).join(', ')}.\nExample: \`+billing stats\`, \`+billing balance <discordId> 500 add\`.`,
        'Billing — Usage',
      ));
      return;
    }

    // Prefix args are parsed positionally per action; slash uses options.
    const target = fromPrefix ? args[1] : ctx.options.getString('target');
    const amount = fromPrefix ? args[2] : ctx.options.getString('amount');
    const mode = fromPrefix ? args[3] : ctx.options.getString('mode');
    const note = fromPrefix
      ? (args.slice(4).join(' ') || null)
      : ctx.options.getString('note');
    const idOption = ctx.options.getInteger('id');
    const usesOption = ctx.options.getInteger('uses');

    try {
      if (ctx.defer) await ctx.defer();

      switch (action) {
        case 'stats':
          await showStats(ctx, store);
          return;
        case 'users':
          await showUsers(ctx, store);
          return;
        case 'user':
          await showUser(ctx, store, target);
          return;
        case 'balance':
          await adjustUserBalance(ctx, store, { target, amount, mode, note });
          return;
        case 'redeem': {
          // Prefix: redeem <amount> [maxUses] [expiryDays]
          // Slash:  amount + uses + id(expiry days)
          const uses = fromPrefix
            ? (args[2] !== undefined ? parseInt(args[2], 10) : null)
            : usesOption;
          const expiryDays = fromPrefix
            ? (args[3] !== undefined ? parseInt(args[3], 10) : null)
            : idOption;
          await redeemCodes(ctx, store, {
            amount: fromPrefix ? args[1] : ctx.options.getString('amount'),
            uses: Number.isInteger(uses) ? uses : null,
            expiryDays: Number.isInteger(expiryDays) ? expiryDays : null,
          });
          return;
        }
        case 'topups': {
          const topups = await store.listPendingTopups();
          await ctx.reply(buildPendingTopupsPanel(topups, ctx.config));
          return;
        }
        case 'smtp':
          await smtpStatus(ctx, target);
          return;
        case 'gateways':
          await showGateways(ctx);
          return;
        case 'currency':
          await manageCurrency(ctx, { args, fromPrefix, target, amount, mode, note });
          return;
        case 'refund': {
          const serviceId = fromPrefix
            ? parseInt(args[1], 10)
            : (idOption ?? parseInt(String(target || ''), 10));
          await askRefund(ctx, store, Number.isInteger(serviceId) ? serviceId : null);
          return;
        }
        case 'suspenduser': {
          if (!target) {
            await ctx.reply(errorPanel('Give a Discord ID, e.g. `+billing suspenduser 123456789012345678`.', 'Billing — Usage'));
            return;
          }
          const user = await findUser(store, target);
          if (!user) {
            await ctx.reply(errorPanel(`No registered user found for \`${truncate(target, 40)}\`.`, 'User Not Found'));
            return;
          }
          await toggleUserSuspend(ctx, pick(user, 'id'));
          return;
        }
        default:
          await showStats(ctx, store);
      }
    } catch (err) {
      await ctx.reply(errorPanel(err.message, 'Billing Admin'));
    }
  },
};

module.exports = [billingCommand];
// Named exports for the billing-interactions handler.
module.exports.doRefund = doRefund;
module.exports.toggleUserSuspend = toggleUserSuspend;
module.exports.billingCommand = billingCommand;
