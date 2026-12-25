'use strict';

/**
 * Wallet + Shop + Buy/Renew logic (Components V2 panels).
 *
 * Money rules enforced here:
 *   - Balance is checked, then deducted FIRST via the store's atomic
 *     adjustBalance() (it throws err.code === 'INSUFFICIENT_BALANCE'
 *     and never lets a balance go negative).
 *   - Only after the deduction do we create the order/invoice and
 *     provision the Pterodactyl server.
 *   - If anything after the deduction fails, the exact amount is
 *     refunded through adjustBalance() (so the refund is also a logged
 *     transaction) and the order/invoice are marked 'refunded'.
 *   - Every money movement therefore goes through the store's
 *     transaction log — this module never edits balances directly.
 *
 * Callers (commands / billing-interactions handler) are responsible
 * for the verified + not-suspended check (auth.requireVerified)
 * before calling buyPlan()/renewService().
 *
 * All panel builders are async and return a ready-to-send payload
 * from components/ui.js panel(). buyPlan()/renewService() return
 * { ok, code?, panel, ... } so the caller can simply reply(panel).
 *
 * Button custom IDs used here:
 *   bill:shop  bill:wallet  bill:topup  bill:redeem  bill:cancel
 *   bill:buy:<planId>          bill:buyconfirm:<planId>
 *   bill:renew:<serviceId>     bill:renewconfirm:<serviceId>
 *   bill:shopselect (select)   bill:topupapprove:<id> / bill:topupreject:<id>
 * Modals: bill:topupModal (amount, note), bill:redeemModal (code)
 *
 * Credit: Its2Pawan
 */

const {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const { panel, errorPanel, truncate } = require('../components/ui');
const store = require('./store');
const { formatMoney, formatDate } = require('./format');
const currencyMod = require('./currency');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PLANS_SHOWN = 25; // Discord select/button ceiling per panel

// ------------------------------------------------------------------ helpers

function currencyOf(ctx) {
  return (ctx && ctx.config && ctx.config.currency) || 'INR';
}

function money(ctx, minor) {
  const value = Number(minor) || 0;
  try {
    return formatMoney(value, currencyOf(ctx));
  } catch (_) {
    return `${(value / 100).toFixed(2)} ${currencyOf(ctx)}`;
  }
}

/**
 * Display an INR-minor amount in the user's display currency
 * (default INR | ₹), keeping the INR value visible when converted.
 * Wallet/plan prices are always stored in INR paise.
 */
function moneyUser(ctx, user, minorInr) {
  const value = Number(minorInr) || 0;
  try {
    currencyMod.ensureCurrencies();
    const row = user && user.id ? currencyMod.getUserCurrency(user.id) : null;
    const code = (row && row.code) || 'INR';
    if (code === 'INR') return currencyMod.formatCurrency(value, 'INR');
    const converted = currencyMod.convertFromInr(value, code);
    return `${currencyMod.formatCurrency(converted, code)} (${currencyMod.formatCurrency(value, 'INR')})`;
  } catch (_) {
    return money(ctx, value);
  }
}

function dateText(value) {
  if (!value) return '—';
  try {
    const out = formatDate(value);
    if (out) return String(out);
  } catch (_) {
    // fall through to ISO date
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

/** Escape Discord markdown in user/plan supplied text. */
function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /([\\`*_~|>])/g,
    '\\$1',
  );
}

function attrs(obj) {
  if (!obj || typeof obj !== 'object') return {};
  return obj.attributes && typeof obj.attributes === 'object' ? obj.attributes : obj;
}

function isActivePlan(plan) {
  return Boolean(plan) && plan.active !== 0 && plan.active !== false;
}

/** stock -1 / null / undefined = unlimited. Returns null when unlimited. */
async function stockLeft(plan) {
  if (!plan || plan.stock === null || plan.stock === undefined || Number(plan.stock) < 0) {
    return null;
  }
  const used = Number(await store.countActiveServicesForPlan(plan.id)) || 0;
  return Math.max(0, Number(plan.stock) - used);
}

function specsLine(plan) {
  const ram =
    Number(plan.memoryMb) >= 1024
      ? `${(Number(plan.memoryMb) / 1024).toFixed(Number(plan.memoryMb) % 1024 === 0 ? 0 : 1)} GB RAM`
      : `${Number(plan.memoryMb) || 0} MB RAM`;
  const disk =
    Number(plan.diskMb) >= 1024
      ? `${(Number(plan.diskMb) / 1024).toFixed(Number(plan.diskMb) % 1024 === 0 ? 0 : 1)} GB Disk`
      : `${Number(plan.diskMb) || 0} MB Disk`;
  const parts = [ram, `${Number(plan.cpuPercent) || 0}% CPU`, disk];
  if (Number(plan.databases) > 0) parts.push(`${plan.databases} DB`);
  if (Number(plan.backups) > 0) parts.push(`${plan.backups} Backups`);
  if (Number(plan.allocations) > 1) parts.push(`${plan.allocations} Allocations`);
  return parts.join(' · ');
}

async function walletOf(user) {
  await store.ensureWallet(user.id);
  const wallet = await store.getWallet(user.id);
  return wallet || { userId: user.id, balanceMinor: 0 };
}

function balanceOf(wallet) {
  return Number(wallet && wallet.balanceMinor) || 0;
}

/** Best-effort audit log; never let logging break a purchase. */
async function audit(ctx, text) {
  try {
    // Lazy require: avoids any load-order cycle with auth.js.
    // eslint-disable-next-line global-require
    const auth = require('./auth');
    if (auth && typeof auth.auditLog === 'function') await auth.auditLog(ctx, text);
  } catch (_) {
    // Audit channel may be unconfigured — purchases must not fail on it.
  }
}

function txLine(ctx, tx) {
  const amount = Number(tx.amountMinor) || 0;
  const sign = amount > 0 ? '+' : amount < 0 ? '−' : '';
  const desc = tx.description ? ` — ${esc(truncate(tx.description, 60))}` : '';
  const when = tx.createdAt ? ` · ${dateText(tx.createdAt)}` : '';
  return `\`${sign}${money(ctx, Math.abs(amount))}\` ${esc(tx.type || 'transaction')}${desc}${when}`;
}

// ------------------------------------------------------------------- panels

/** Shop panel: every active plan with price/specs/duration/stock. */
async function buildShopPanel(ctx, user) {
  const [plansRaw, wallet] = await Promise.all([
    store.listPlans({ activeOnly: true }),
    walletOf(user),
  ]);
  const plans = (Array.isArray(plansRaw) ? plansRaw : [])
    .filter(isActivePlan)
    .slice(0, MAX_PLANS_SHOWN);

  if (plans.length === 0) {
    return panel({
      title: 'Shop',
      body:
        `Your balance: **${moneyUser(ctx, user, balanceOf(wallet))}**\n\n` +
        'No plans are available right now. Please check back later.',
      buttons: [
        { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        { id: 'bill:topup', label: 'Top Up', style: 'primary' },
      ],
      footer: 'Credit: Its2Pawan',
    });
  }

  const left = await Promise.all(plans.map((plan) => stockLeft(plan)));

  const fields = plans.map((plan, i) => {
    const stock = left[i] === null ? 'Unlimited stock' : left[i] > 0 ? `${left[i]} in stock` : 'Out of stock';
    const lines = [
      `**${moneyUser(ctx, user, plan.priceMinor)}** / ${plan.durationDays} days · ${stock}`,
      specsLine(plan),
    ];
    if (plan.description) lines.push(esc(truncate(plan.description, 160)));
    return { name: `#${plan.id} ${esc(plan.name)}`, value: lines.join('\n') };
  });

  return panel({
    title: 'Shop — Server Plans',
    body:
      `Your balance: **${moneyUser(ctx, user, balanceOf(wallet))}**\n` +
      'Pick a plan below to review it before buying. The price is deducted ' +
      'from your wallet only when you confirm.',
    fields,
    selects: [
      {
        id: 'bill:shopselect',
        placeholder: 'Select a plan to buy',
        options: plans.map((plan, i) => ({
          label: truncate(`#${plan.id} ${plan.name}`, 100),
          value: String(plan.id),
          description: truncate(
            `${money(ctx, plan.priceMinor)} / ${plan.durationDays}d · ${specsLine(plan)}` +
              (left[i] === 0 ? ' · OUT OF STOCK' : ''),
            100,
          ),
        })),
      },
    ],
    buttons: [
      ...plans.map((plan, i) => ({
        id: `bill:buy:${plan.id}`,
        label: truncate(`Buy #${plan.id} ${plan.name}`, 80),
        style: 'success',
        disabled: left[i] === 0,
      })),
      { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
      { id: 'bill:topup', label: 'Top Up', style: 'primary' },
    ],
    footer: 'Prices are charged from your wallet balance. Credit: Its2Pawan',
  });
}

/**
 * Wallet panel: balance + recent transactions.
 * opts: { history?: boolean, limit?: number }
 */
async function buildWalletPanel(ctx, user, opts = {}) {
  const limit = opts.limit || (opts.history ? 15 : 5);
  const [wallet, txsRaw, topupsRaw] = await Promise.all([
    walletOf(user),
    store.listTransactions(user.id, limit),
    typeof store.listTopups === 'function'
      ? Promise.resolve(store.listTopups(user.id)).catch(() => [])
      : [],
  ]);
  const txs = Array.isArray(txsRaw) ? txsRaw : [];
  const pendingTopups = (Array.isArray(topupsRaw) ? topupsRaw : []).filter(
    (t) => t && t.status === 'pending',
  );

  const fields = [
    {
      name: 'Balance',
      value: `**${moneyUser(ctx, user, balanceOf(wallet))}**`,
    },
    {
      name: opts.history ? `Transaction History (last ${txs.length})` : 'Recent Transactions',
      value: txs.length > 0 ? txs.map((tx) => txLine(ctx, tx)).join('\n') : 'No transactions yet.',
    },
  ];
  if (pendingTopups.length > 0) {
    fields.push({
      name: 'Pending Top-Ups',
      value: pendingTopups
        .slice(0, 5)
        .map((t) => `#${t.id} — ${money(ctx, t.amountMinor)} · waiting for admin approval`)
        .join('\n'),
    });
  }

  return panel({
    title: 'My Wallet',
    body: 'Top up your balance, redeem a code, or spend it in the shop.',
    fields,
    buttons: [
      { id: 'bill:topup', label: 'Top Up', style: 'primary' },
      { id: 'bill:redeem', label: 'Redeem Code', style: 'secondary' },
      { id: 'bill:shop', label: 'Shop', style: 'success' },
    ],
    footer: 'Gateway payments credit automatically. Manual UPI needs admin approval. Credit: Its2Pawan',
  });
}

/** Shown when the wallet cannot cover a purchase/renewal. */
async function insufficientPanel(ctx, user, neededMinor) {
  const wallet = await walletOf(user);
  const balance = balanceOf(wallet);
  const needed = Number(neededMinor) || 0;
  const shortfall = Math.max(0, needed - balance);
  return panel({
    title: 'Insufficient Balance',
    body:
      `This costs **${money(ctx, needed)}** but your balance is ` +
      `**${money(ctx, balance)}**.\n` +
      `You need **${money(ctx, shortfall)}** more. Top up your wallet or ` +
      'redeem a code, then try again — nothing was charged.',
    buttons: [
      { id: 'bill:topup', label: 'Top Up', style: 'primary' },
      { id: 'bill:redeem', label: 'Redeem Code', style: 'secondary' },
      { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
    ],
    footer: 'Credit: Its2Pawan',
  });
}

/** Buy confirmation: price, balance before/after, specs, expiry preview. */
async function buildBuyConfirmPanel(ctx, user, plan) {
  const wallet = await walletOf(user);
  const balance = balanceOf(wallet);
  const price = Number(plan.priceMinor) || 0;
  const enough = balance >= price;
  const left = await stockLeft(plan);
  const expires = new Date(Date.now() + (Number(plan.durationDays) || 0) * DAY_MS);

  return panel({
    title: `Confirm Purchase — ${truncate(plan.name, 60)}`,
    body: enough
      ? 'Review the details, then confirm. The amount is deducted from your ' +
        'wallet and your server is created right away. If server creation ' +
        'fails, you are refunded automatically.'
      : 'Your balance is not enough for this plan. Top up first — nothing ' +
        'will be charged.',
    fields: [
      { name: 'Plan', value: `#${plan.id} ${esc(plan.name)}` },
      { name: 'Specs', value: specsLine(plan) },
      {
        name: 'Price',
        value:
          `**${money(ctx, price)}** for ${plan.durationDays} days` +
          (left === null ? '' : `\nStock left: ${left}`),
      },
      {
        name: 'Wallet',
        value:
          `Balance now: **${money(ctx, balance)}**\n` +
          `Balance after: **${money(ctx, balance - price)}**`,
      },
      { name: 'Expires', value: dateText(expires.toISOString()) },
    ],
    buttons: [
      {
        id: `bill:buyconfirm:${plan.id}`,
        label: `Confirm — Pay ${money(ctx, price)}`,
        style: 'success',
        disabled: !enough || left === 0,
      },
      { id: 'bill:cancel', label: 'Cancel', style: 'secondary' },
      ...(enough ? [] : [{ id: 'bill:topup', label: 'Top Up', style: 'primary' }]),
    ],
    footer: 'Credit: Its2Pawan',
  });
}

/**
 * Renew confirmation. `service` may be a service row or a service id.
 */
async function buildRenewConfirmPanel(ctx, user, service) {
  const svc =
    service && typeof service === 'object' ? service : await store.getService(service);
  if (!svc) return errorPanel('That service was not found.', 'Service Not Found');
  if (String(svc.userId) !== String(user.id)) {
    return errorPanel('That service does not belong to you.', 'Not Your Service');
  }

  const [plan, wallet] = await Promise.all([store.getPlan(svc.planId), walletOf(user)]);
  if (!plan) return errorPanel('The plan for this service no longer exists.', 'Plan Not Found');

  const balance = balanceOf(wallet);
  const price = Number(plan.priceMinor) || 0;
  const enough = balance >= price;
  const currentExpiry = svc.expiresAt ? new Date(svc.expiresAt).getTime() : 0;
  const base = Math.max(Date.now(), Number.isFinite(currentExpiry) ? currentExpiry : 0);
  const newExpiry = new Date(base + (Number(plan.durationDays) || 0) * DAY_MS);

  return panel({
    title: `Confirm Renewal — Service #${svc.id}`,
    body: enough
      ? 'Renewing extends your expiry from the later of now / current expiry. ' +
        'If the service is suspended, we try to unsuspend it after payment.'
      : 'Your balance is not enough to renew. Top up first — nothing will be charged.',
    fields: [
      {
        name: 'Service',
        value:
          `#${svc.id}${svc.serverName ? ` ${esc(svc.serverName)}` : ''} · ` +
          `plan ${esc(plan.name)} · status ${esc(svc.status || 'active')}`,
      },
      {
        name: 'Price',
        value: `**${money(ctx, price)}** for ${plan.durationDays} more days`,
      },
      {
        name: 'Expiry',
        value:
          `Current: ${dateText(svc.expiresAt)}\n` +
          `After renewal: **${dateText(newExpiry.toISOString())}**`,
      },
      {
        name: 'Wallet',
        value:
          `Balance now: **${money(ctx, balance)}**\n` +
          `Balance after: **${money(ctx, balance - price)}**`,
      },
    ],
    buttons: [
      {
        id: `bill:renewconfirm:${svc.id}`,
        label: `Confirm — Pay ${money(ctx, price)}`,
        style: 'success',
        disabled: !enough,
      },
      { id: 'bill:cancel', label: 'Cancel', style: 'secondary' },
      ...(enough ? [] : [{ id: 'bill:topup', label: 'Top Up', style: 'primary' }]),
    ],
    footer: 'Credit: Its2Pawan',
  });
}

// ------------------------------------------------------------------- modals

function buildTopupModal() {
  return new ModalBuilder()
    .setCustomId('bill:topupModal')
    .setTitle('Top Up Wallet')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('amount')
          .setLabel('Amount (e.g. 100 or 99.50)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(20)
          .setPlaceholder('100'),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('note')
          .setLabel('Note / UPI transaction ID (optional)')
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(false)
          .setMaxLength(500)
          .setPlaceholder('UPI ref / your Discord username'),
      ),
    );
}

function buildRedeemModal() {
  return new ModalBuilder()
    .setCustomId('bill:redeemModal')
    .setTitle('Redeem Code')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('code')
          .setLabel('Redeem code')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(64)
          .setPlaceholder('XXXX-XXXX-XXXX'),
      ),
    );
}

// --------------------------------------------------------------- provisioning

/** First free (unassigned) allocation on the plan's node, paging as needed. */
async function findFreeAllocation(ptero, nodeId) {
  for (let page = 1; page <= 10; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await ptero.listAllocations(nodeId, page);
    const list = res && Array.isArray(res.data) ? res.data : [];
    const free = list.map(attrs).find((a) => a && a.assigned === false);
    if (free) return free;
    const pagination = (res && res.meta && res.meta.pagination) || {};
    const totalPages = Number(pagination.total_pages) || 1;
    if (page >= totalPages || list.length === 0) break;
  }
  return null;
}

/**
 * Build the Pterodactyl create-server payload from the plan + egg
 * defaults (docker image, startup command, environment variables).
 */
async function buildServerPayload(ctx, user, plan) {
  const pteroUserId =
    user.pteroUserId ?? user.pterodactylUserId ?? user.panelUserId ?? user.pteroId;
  if (!pteroUserId) {
    throw new Error('Your account is not linked to a panel user yet. Verify again or contact an admin.');
  }
  if (!plan.eggId || !plan.nestId || !plan.nodeId) {
    throw new Error('This plan is not fully configured (egg/nest/node missing). Contact an admin.');
  }

  const eggRes = await ctx.ptero.getEgg(plan.nestId, plan.eggId);
  const egg = attrs(eggRes);
  const dockerImage =
    egg.docker_image ||
    (egg.docker_images && Object.values(egg.docker_images)[0]) ||
    null;
  if (!dockerImage || !egg.startup) {
    throw new Error('The plan egg has no docker image / startup command configured.');
  }

  const variables =
    (egg.relationships &&
      egg.relationships.variables &&
      Array.isArray(egg.relationships.variables.data) &&
      egg.relationships.variables.data) ||
    [];
  const environment = {};
  for (const variable of variables) {
    const v = attrs(variable);
    if (v.env_variable) {
      environment[v.env_variable] =
        v.default_value === null || v.default_value === undefined ? '' : String(v.default_value);
    }
  }

  const allocation = await findFreeAllocation(ctx.ptero, plan.nodeId);
  if (!allocation) {
    throw new Error('No free allocation (port) is available on this node right now.');
  }

  const ownerName = user.username || (ctx.user && ctx.user.username) || `user-${user.id}`;
  return {
    name: truncate(`${plan.name} - ${ownerName}`, 100),
    user: Number(pteroUserId),
    egg: Number(plan.eggId),
    docker_image: dockerImage,
    startup: egg.startup,
    environment,
    limits: {
      memory: Number(plan.memoryMb) || 0,
      swap: Number(plan.swapMb) || 0,
      disk: Number(plan.diskMb) || 0,
      io: Number(plan.io) || 500,
      cpu: Number(plan.cpuPercent) || 0,
    },
    feature_limits: {
      databases: Number(plan.databases) || 0,
      allocations: Number(plan.allocations) || 1,
      backups: Number(plan.backups) || 0,
    },
    allocation: { default: Number(allocation.id) },
  };
}

/**
 * Refund a deducted amount and mark order/invoice accordingly.
 * Returns true when the money is safely back in the wallet.
 */
async function refund(ctx, user, amountMinor, order, invoice, reason) {
  let refunded = false;
  try {
    await store.adjustBalance(user.id, amountMinor, {
      type: 'refund',
      description: `Refund: ${reason}`,
      ref: order ? `order:${order.id}` : null,
    });
    refunded = true;
  } catch (_) {
    refunded = false;
  }
  const status = refunded ? 'refunded' : 'failed';
  try {
    if (order) await store.updateOrder(order.id, { status });
  } catch (_) { /* best effort */ }
  try {
    if (invoice) await store.updateInvoice(invoice.id, { status });
  } catch (_) { /* best effort */ }
  return refunded;
}

// ------------------------------------------------------------------ buy/renew

/**
 * Buy a plan. Caller must have done verified + not-suspended checks.
 * @returns {Promise<{ok: boolean, code?: string, panel: object,
 *   service?: object, order?: object, invoice?: object, error?: Error}>}
 */
async function buyPlan(ctx, user, planId) {
  const plan = await store.getPlan(planId);
  if (!plan) {
    return { ok: false, code: 'PLAN_NOT_FOUND', panel: errorPanel('That plan was not found.', 'Plan Not Found') };
  }
  if (!isActivePlan(plan)) {
    return {
      ok: false,
      code: 'PLAN_INACTIVE',
      panel: errorPanel(`Plan **${esc(plan.name)}** is not available for purchase right now.`, 'Plan Unavailable'),
    };
  }

  const left = await stockLeft(plan);
  if (left !== null && left <= 0) {
    return {
      ok: false,
      code: 'OUT_OF_STOCK',
      panel: panel({
        title: 'Out of Stock',
        body: `Plan **${esc(plan.name)}** is out of stock right now. Nothing was charged.`,
        buttons: [
          { id: 'bill:shop', label: 'Back to Shop', style: 'primary' },
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        ],
        footer: 'Credit: Its2Pawan',
      }),
    };
  }

  const price = Number(plan.priceMinor) || 0;
  const wallet = await walletOf(user);
  if (balanceOf(wallet) < price) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      panel: await insufficientPanel(ctx, user, price),
    };
  }

  // 1) Deduct FIRST, atomically. Balance can never go negative.
  try {
    await store.adjustBalance(user.id, -price, {
      type: 'purchase',
      description: `Purchase: ${plan.name} (${plan.durationDays} days)`,
      ref: `plan:${plan.id}`,
    });
  } catch (err) {
    if (err && err.code === 'INSUFFICIENT_BALANCE') {
      return {
        ok: false,
        code: 'INSUFFICIENT_BALANCE',
        panel: await insufficientPanel(ctx, user, price),
      };
    }
    throw err;
  }

  // 2) Order + invoice, then provision. Any failure => auto refund.
  let order = null;
  let invoice = null;
  let createdServerId = null;
  try {
    order = await store.createOrder({
      userId: user.id,
      planId: plan.id,
      amountMinor: price,
      status: 'pending',
    });
    invoice = await store.createInvoice({
      userId: user.id,
      orderId: order ? order.id : null,
      amountMinor: price,
      status: 'unpaid',
    });

    const payload = await buildServerPayload(ctx, user, plan);
    const serverRes = await ctx.ptero.createServer(payload);
    const server = attrs(serverRes);
    if (!server.id) throw new Error('Panel did not return a server ID.');
    createdServerId = server.id;

    const expiresAt = new Date(Date.now() + (Number(plan.durationDays) || 0) * DAY_MS).toISOString();
    const service = await store.createService({
      userId: user.id,
      planId: plan.id,
      orderId: order ? order.id : null,
      pteroServerId: Number(server.id),
      pteroIdentifier: server.identifier || null,
      serverName: payload.name,
      status: 'active',
      expiresAt,
    });

    if (order) order = (await store.updateOrder(order.id, { status: 'completed' })) || order;
    if (invoice) {
      invoice =
        (await store.updateInvoice(invoice.id, {
          status: 'paid',
          paidAt: new Date().toISOString(),
        })) || invoice;
    }

    const after = await walletOf(user);
    await audit(
      ctx,
      `Purchase: user #${user.id} (${user.username || user.discordId || '?'}) bought ` +
        `plan #${plan.id} ${plan.name} for ${money(ctx, price)} — service #${service.id}, ` +
        `server ${server.identifier || server.id}, expires ${dateText(expiresAt)}.`,
    );

    return {
      ok: true,
      service,
      order,
      invoice,
      panel: panel({
        title: 'Purchase Successful',
        body:
          `Your server **${esc(payload.name)}** is being created on the panel.\n` +
          'Give it a minute to install, then manage it from the panel / bot.',
        fields: [
          { name: 'Plan', value: `#${plan.id} ${esc(plan.name)} · ${specsLine(plan)}` },
          {
            name: 'Service',
            value:
              `#${service.id}${server.identifier ? ` · server \`${server.identifier}\`` : ''}\n` +
              `Expires: **${dateText(expiresAt)}** (${plan.durationDays} days)`,
          },
          {
            name: 'Payment',
            value:
              `Paid: **${money(ctx, price)}**` +
              (invoice ? ` · Invoice #${invoice.id}` : '') +
              (order ? ` · Order #${order.id}` : '') +
              `\nBalance now: **${money(ctx, balanceOf(after))}**`,
          },
        ],
        buttons: [
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
          { id: 'bill:shop', label: 'Shop', style: 'primary' },
        ],
        footer: 'Renew before expiry to keep your server. Credit: Its2Pawan',
      }),
    };
  } catch (err) {
    // Server exists but the service record failed: remove the orphan so
    // the user is not left with an untracked (and unpaid-for) server.
    if (createdServerId) {
      try {
        await ctx.ptero.deleteServer(createdServerId, true);
      } catch (_) { /* best effort */ }
    }
    const refunded = await refund(
      ctx,
      user,
      price,
      order,
      invoice,
      `server creation failed for plan ${plan.name}`,
    );
    await audit(
      ctx,
      `Purchase FAILED for user #${user.id}, plan #${plan.id} ${plan.name}: ` +
        `${(err && err.message) || err} — refund ${refunded ? 'done' : 'FAILED, manual fix needed'}.`,
    );
    return {
      ok: false,
      code: 'PROVISION_FAILED',
      error: err,
      panel: panel({
        title: 'Purchase Failed — Refunded',
        body:
          `Your server could not be created: ${esc(truncate((err && err.message) || String(err), 300))}\n\n` +
          (refunded
            ? `**${money(ctx, price)}** has been refunded to your wallet automatically.`
            : `The automatic refund of **${money(ctx, price)}** failed — please contact an admin with this message.`),
        buttons: [
          { id: 'bill:shop', label: 'Back to Shop', style: 'primary' },
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        ],
        footer: 'Credit: Its2Pawan',
      }),
    };
  }
}

/**
 * Renew a service. Caller must have done verified + not-suspended checks.
 * Expiry extends from max(now, current expiry) + plan duration.
 * @returns {Promise<{ok: boolean, code?: string, panel: object,
 *   service?: object, order?: object, invoice?: object, error?: Error}>}
 */
async function renewService(ctx, user, serviceId) {
  const service = await store.getService(serviceId);
  if (!service) {
    return { ok: false, code: 'SERVICE_NOT_FOUND', panel: errorPanel('That service was not found.', 'Service Not Found') };
  }
  if (String(service.userId) !== String(user.id)) {
    return { ok: false, code: 'NOT_OWNER', panel: errorPanel('That service does not belong to you.', 'Not Your Service') };
  }

  const plan = await store.getPlan(service.planId);
  if (!plan) {
    return {
      ok: false,
      code: 'PLAN_NOT_FOUND',
      panel: errorPanel('The plan for this service no longer exists. Contact an admin to renew.', 'Plan Not Found'),
    };
  }

  const price = Number(plan.priceMinor) || 0;
  const wallet = await walletOf(user);
  if (balanceOf(wallet) < price) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      panel: await insufficientPanel(ctx, user, price),
    };
  }

  // 1) Deduct FIRST, atomically.
  try {
    await store.adjustBalance(user.id, -price, {
      type: 'renewal',
      description: `Renewal: service #${service.id} (${plan.name}, ${plan.durationDays} days)`,
      ref: `service:${service.id}`,
    });
  } catch (err) {
    if (err && err.code === 'INSUFFICIENT_BALANCE') {
      return {
        ok: false,
        code: 'INSUFFICIENT_BALANCE',
        panel: await insufficientPanel(ctx, user, price),
      };
    }
    throw err;
  }

  // 2) Order + invoice, then extend expiry. Any failure => auto refund.
  let order = null;
  let invoice = null;
  try {
    order = await store.createOrder({
      userId: user.id,
      planId: plan.id,
      amountMinor: price,
      status: 'pending',
    });
    invoice = await store.createInvoice({
      userId: user.id,
      orderId: order ? order.id : null,
      amountMinor: price,
      status: 'unpaid',
    });

    const currentExpiry = service.expiresAt ? new Date(service.expiresAt).getTime() : 0;
    const base = Math.max(Date.now(), Number.isFinite(currentExpiry) ? currentExpiry : 0);
    const newExpiry = new Date(base + (Number(plan.durationDays) || 0) * DAY_MS).toISOString();
    const wasSuspended = service.status === 'suspended' || service.status === 'expired';

    const updated =
      (await store.updateService(service.id, {
        expiresAt: newExpiry,
        status: 'active',
      })) || { ...service, expiresAt: newExpiry, status: 'active' };

    // Unsuspend is best-effort: the renewal is paid and recorded, so a
    // panel hiccup here must not refund/undo it — just report it.
    let unsuspendNote = '';
    if (wasSuspended) {
      const pteroId = service.pteroServerId ?? service.serverId ?? service.appId;
      if (pteroId && ctx.ptero && typeof ctx.ptero.unsuspendServer === 'function') {
        try {
          await ctx.ptero.unsuspendServer(pteroId);
          unsuspendNote = '\nYour server has been unsuspended.';
        } catch (err) {
          unsuspendNote =
            `\nExpiry is extended, but unsuspending the server failed ` +
            `(${esc(truncate((err && err.message) || String(err), 160))}). ` +
            'Please contact an admin — your payment is safe.';
        }
      }
    }

    if (order) order = (await store.updateOrder(order.id, { status: 'completed' })) || order;
    if (invoice) {
      invoice =
        (await store.updateInvoice(invoice.id, {
          status: 'paid',
          paidAt: new Date().toISOString(),
        })) || invoice;
    }

    const after = await walletOf(user);
    await audit(
      ctx,
      `Renewal: user #${user.id} (${user.username || user.discordId || '?'}) renewed ` +
        `service #${service.id} (${plan.name}) for ${money(ctx, price)} — new expiry ${dateText(newExpiry)}.`,
    );

    return {
      ok: true,
      service: updated,
      order,
      invoice,
      panel: panel({
        title: 'Renewal Successful',
        body: `Service **#${service.id}**${service.serverName ? ` (${esc(service.serverName)})` : ''} is renewed.${unsuspendNote}`,
        fields: [
          {
            name: 'Expiry',
            value:
              `Was: ${dateText(service.expiresAt)}\n` +
              `Now: **${dateText(newExpiry)}** (+${plan.durationDays} days)`,
          },
          {
            name: 'Payment',
            value:
              `Paid: **${money(ctx, price)}**` +
              (invoice ? ` · Invoice #${invoice.id}` : '') +
              (order ? ` · Order #${order.id}` : '') +
              `\nBalance now: **${money(ctx, balanceOf(after))}**`,
          },
        ],
        buttons: [
          { id: `bill:renew:${service.id}`, label: 'Renew Again', style: 'success' },
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        ],
        footer: 'Credit: Its2Pawan',
      }),
    };
  } catch (err) {
    const refunded = await refund(
      ctx,
      user,
      price,
      order,
      invoice,
      `renewal failed for service #${service.id}`,
    );
    await audit(
      ctx,
      `Renewal FAILED for user #${user.id}, service #${service.id}: ` +
        `${(err && err.message) || err} — refund ${refunded ? 'done' : 'FAILED, manual fix needed'}.`,
    );
    return {
      ok: false,
      code: 'RENEW_FAILED',
      error: err,
      panel: panel({
        title: 'Renewal Failed — Refunded',
        body:
          `Your service could not be renewed: ${esc(truncate((err && err.message) || String(err), 300))}\n\n` +
          (refunded
            ? `**${money(ctx, price)}** has been refunded to your wallet automatically.`
            : `The automatic refund of **${money(ctx, price)}** failed — please contact an admin with this message.`),
        buttons: [
          { id: `bill:renew:${service.id}`, label: 'Try Again', style: 'primary' },
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        ],
        footer: 'Credit: Its2Pawan',
      }),
    };
  }
}

// ------------------------------------------------------------- topup / redeem

/** Panel an admin sees for a pending top-up, with approve/reject buttons. */
function buildTopupAdminPanel(ctx, user, topup) {
  const discordId = user.discordId || (ctx.user && ctx.user.id);
  return panel({
    title: `Top-Up Request #${topup.id}`,
    body:
      'Verify the manual UPI payment first, then approve or reject. ' +
      'Approving credits the wallet; rejecting does not charge anything.',
    fields: [
      {
        name: 'User',
        value:
          `${discordId ? `<@${discordId}>` : esc(user.username || 'unknown')} ` +
          `(account #${user.id}${user.username ? `, ${esc(user.username)}` : ''})`,
      },
      { name: 'Amount', value: `**${money(ctx, topup.amountMinor)}**` },
      ...(topup.note ? [{ name: 'Note / UPI Ref', value: esc(truncate(topup.note, 500)) }] : []),
    ],
    buttons: [
      { id: `bill:topupapprove:${topup.id}`, label: 'Approve', style: 'success' },
      { id: `bill:topupreject:${topup.id}`, label: 'Reject', style: 'danger' },
    ],
    footer: 'Manual payment — no automatic gateway. Credit: Its2Pawan',
  });
}

/** Send the admin panel to the admin channel, else DM every owner. Best effort. */
async function notifyAdminsTopup(ctx, user, topup) {
  const payload = buildTopupAdminPanel(ctx, user, topup);
  const config = (ctx && ctx.config) || {};
  const client = ctx && ctx.client;
  if (!client) return false;

  if (config.adminChannelId && client.channels && typeof client.channels.fetch === 'function') {
    try {
      const channel = await client.channels.fetch(config.adminChannelId);
      if (channel && typeof channel.send === 'function') {
        await channel.send(payload);
        return true;
      }
    } catch (_) {
      // Fall through to owner DMs.
    }
  }

  let sent = false;
  for (const ownerId of config.ownerIds || []) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const owner = await client.users.fetch(ownerId);
      // eslint-disable-next-line no-await-in-loop
      if (owner) await owner.send(payload);
      sent = true;
    } catch (_) {
      // Owner DMs may be closed; try the next one.
    }
  }
  return sent;
}

/**
 * Create a manual top-up request and notify admins.
 * Payment itself is manual (UPI) — there is NO payment gateway here.
 * @returns {Promise<{ok: boolean, topup?: object, panel: object}>}
 */
async function requestTopup(ctx, user, amountMinor, note) {
  const amount = Number(amountMinor);
  if (!Number.isInteger(amount) || amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      panel: errorPanel('Enter a valid amount greater than 0, e.g. `100` or `99.50`.', 'Invalid Amount'),
    };
  }

  const topup = await store.createTopup({
    userId: user.id,
    amountMinor: amount,
    method: 'upi',
    note: note ? truncate(String(note), 500) : null,
    status: 'pending',
  });

  const notified = await notifyAdminsTopup(ctx, user, topup);
  await audit(
    ctx,
    `Top-up request #${topup.id}: user #${user.id} (${user.username || user.discordId || '?'}) ` +
      `requested ${money(ctx, amount)} (manual UPI, pending approval).`,
  );

  const upiId = ctx && ctx.config && ctx.config.upiId;
  const lines = [
    `Top-up request **#${topup.id}** created for **${money(ctx, amount)}**.`,
    '',
    '**Payment is manual — there is no automatic payment gateway.**',
  ];
  if (upiId) {
    lines.push(`Pay **${money(ctx, amount)}** via UPI to:`, `\`${upiId}\``);
  } else {
    lines.push('Ask an admin for the UPI ID / payment details.');
  }
  lines.push(
    'Write your Discord username in the UPI note, then send the payment ' +
      'screenshot / transaction ID to an admin.',
    'Your balance is added only after an admin verifies the payment and ' +
      'approves this request.',
  );
  if (!notified) {
    lines.push('', 'Note: admins could not be notified automatically — please ping an admin with your request ID.');
  }

  return {
    ok: true,
    topup,
    panel: panel({
      title: 'Top-Up Request Created',
      body: lines.join('\n'),
      buttons: [
        { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        { id: 'bill:shop', label: 'Shop', style: 'primary' },
      ],
      footer: 'Credit: Its2Pawan',
    }),
  };
}

/**
 * Redeem a code into the wallet. Store throws err.code CODE_* on failure.
 * @returns {Promise<{ok: boolean, code?: string, panel: object, result?: any}>}
 */
async function redeemForUser(ctx, user, code) {
  const clean = String(code || '').trim();
  if (!clean) {
    return { ok: false, code: 'CODE_EMPTY', panel: errorPanel('Enter a redeem code first.', 'Redeem Code') };
  }

  let result;
  try {
    result = await store.redeemCode(user.id, clean);
  } catch (err) {
    const messages = {
      CODE_NOT_FOUND: 'That code does not exist. Check for typos and try again.',
      CODE_INVALID: 'That code is not valid.',
      CODE_INACTIVE: 'That code is no longer active.',
      CODE_EXPIRED: 'That code has expired.',
      CODE_EXHAUSTED: 'That code has already been used up.',
      CODE_ALREADY_USED: 'You have already redeemed that code.',
      CODE_USED: 'That code has already been used.',
    };
    const known = err && messages[err.code];
    return {
      ok: false,
      code: (err && err.code) || 'CODE_FAILED',
      error: err,
      panel: panel({
        title: 'Redeem Failed',
        body: known || `Could not redeem that code: ${esc(truncate((err && err.message) || String(err), 200))}`,
        buttons: [
          { id: 'bill:redeem', label: 'Try Another Code', style: 'primary' },
          { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
        ],
        footer: 'Credit: Its2Pawan',
      }),
    };
  }

  const wallet = await walletOf(user);
  const credited =
    result && Number.isFinite(Number(result.amountMinor)) ? Number(result.amountMinor) : null;
  await audit(
    ctx,
    `Redeem: user #${user.id} (${user.username || user.discordId || '?'}) redeemed a code` +
      (credited !== null ? ` for ${money(ctx, credited)}` : '') +
      ` — balance now ${money(ctx, balanceOf(wallet))}.`,
  );

  return {
    ok: true,
    result,
    panel: panel({
      title: 'Code Redeemed',
      body:
        (credited !== null
          ? `**${money(ctx, credited)}** has been added to your wallet.\n`
          : 'Your code has been redeemed.\n') +
        `Balance now: **${money(ctx, balanceOf(wallet))}**`,
      buttons: [
        { id: 'bill:shop', label: 'Shop', style: 'success' },
        { id: 'bill:wallet', label: 'My Wallet', style: 'secondary' },
      ],
      footer: 'Credit: Its2Pawan',
    }),
  };
}

module.exports = {
  buildShopPanel,
  buildWalletPanel,
  buildBuyConfirmPanel,
  buildRenewConfirmPanel,
  insufficientPanel,
  buildTopupModal,
  buildRedeemModal,
  buildTopupAdminPanel,
  buyPlan,
  renewService,
  requestTopup,
  redeemForUser,
  // Exposed for reuse/testing by the billing interactions handler.
  specsLine,
  stockLeft,
};
