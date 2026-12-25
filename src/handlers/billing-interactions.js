'use strict';

/**
 * Billing button / select / modal interactions (Components V2).
 *
 * Custom ID map:
 *   bill:register / bill:verify      open register / verify modal
 *   bill:resend                      resend the OTP code
 *   bill:account                     account panel (ephemeral)
 *   bill:shop / bill:shopselect      shop panel / plan picked → buy confirm
 *   bill:wallet                      wallet panel (ephemeral)
 *   bill:topup / bill:redeem         open top-up / redeem modal
 *   bill:buy:<planId>                buy confirmation panel
 *   bill:buyconfirm:<planId>         execute purchase (shop.buyPlan)
 *   bill:renew:<serviceId>           renew confirmation panel
 *   bill:renewconfirm:<serviceId>    execute renewal (shop.renewService)
 *   bill:services / bill:orders / bill:invoices   own billing history
 *   bill:cancel                      cancel the current confirmation
 *   bill:dashboard / bill:admindashboard          admin dashboard
 *   bill:topups / bill:admintopups                pending top-ups (admin)
 *   bill:topupapprove:<id> / bill:topupreject:<id>  review top-up (admin)
 *   bill:plan*                       plan wizard/admin (plan.js delegate)
 *   bill:refundconfirm:<serviceId>:<0|1>          refund (admin)
 *   bill:usersuspend:<userId>        suspend/unsuspend user (admin)
 *   bill:gateway:<amountMinor>:<cur> gateway picked (select) -> payment
 *   bill:paycheck:<paymentId>        poll gateway, credit once on paid
 *   bill:currency                    display currency picked (select)
 *
 * Modals:
 *   bill:registerModal   username, email, password
 *   bill:verifyModal     code
 *   bill:topupModal      amount, note
 *   bill:redeemModal     code
 *   bill:planModal[2|3][:<id>]   plan wizard (plan.js delegate)
 *
 * Both handlers return true when the interaction was a billing one
 * (handled here) and false otherwise, so the caller can fall through
 * to the panel-manager handler.
 *
 * Credit: Its2Pawan
 */

const fs = require('node:fs');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const { panel, errorPanel, successPanel, truncate } = require('../components/ui');
const { isAdmin } = require('../utils/permissions');

/** Require a sibling module if it exists yet (parallel-built files). */
function loadModule(...segments) {
  const file = path.join(__dirname, '..', ...segments);
  if (!fs.existsSync(`${file}.js`)) return null;
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(file);
}

const store = loadModule('billing', 'store');
const auth = loadModule('billing', 'auth');
const shop = loadModule('billing', 'shop');
const format = loadModule('billing', 'format');
const adminPanels = loadModule('billing', 'admin-panels');
const planCommand = loadModule('commands', 'plan');
const billingAdmin = loadModule('commands', 'billingadmin');
const ordersCommands = loadModule('commands', 'orders');
const paymentFlow = loadModule('billing', 'payment-flow');
const currencyMod = loadModule('billing', 'currency');

const ADMIN_ACTIONS = new Set([
  'dashboard',
  'admindashboard',
  'topups',
  'admintopups',
  'topupapprove',
  'topupreject',
  'refundconfirm',
  'usersuspend',
]);

// ------------------------------------------------------------------ context

/**
 * Build the command-style ctx auth/shop functions expect.
 * mode 'ephemeral': fresh ephemeral reply (sensitive panels).
 * mode 'update':    edit the message the button lives on.
 * defer() is idempotent, so callees may defer again safely.
 */
function makeCtx(interaction, base, mode = 'ephemeral') {
  const ephemeral = mode === 'ephemeral';
  return {
    config: base.config,
    ptero: base.ptero,
    client: base.client,
    store,
    user: interaction.user,
    member: interaction.member,
    args: [],
    options: {
      getString: () => null,
      getInteger: () => null,
      getBoolean: () => null,
    },
    channel: interaction.channel || null,
    guild: interaction.guild || null,
    source: interaction.isModalSubmit && interaction.isModalSubmit() ? 'modal' : 'component',
    interaction,
    message: interaction.message || null,
    reply: async (payload) => {
      if (interaction.deferred || interaction.replied) {
        return interaction.editReply(payload);
      }
      return interaction.reply({
        ...payload,
        flags:
          MessageFlags.IsComponentsV2 |
          (ephemeral ? MessageFlags.Ephemeral : 0),
      });
    },
    defer: async () => {
      if (interaction.deferred || interaction.replied) return;
      if (ephemeral) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      } else if (typeof interaction.deferUpdate === 'function') {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply();
      }
    },
  };
}

/** Ephemeral Components V2 error, whatever state the interaction is in. */
async function sendError(interaction, mode, err, context) {
  const payload = errorPanel(
    truncate(`${context ? `${context}: ` : ''}${(err && err.message) || err}`, 500),
  );
  try {
    if (interaction.deferred && mode === 'ephemeral') {
      await interaction.editReply(payload);
    } else if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      });
    }
  } catch (_) {
    // Interaction expired; nothing more we can do.
  }
}

function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /([\\`*_~|>])/g,
    '\\$1',
  );
}

function money(ctx, minor) {
  const value = Number(minor) || 0;
  const currency = (ctx.config && ctx.config.currency) || 'INR';
  if (format && typeof format.formatMoney === 'function') {
    try {
      const out = format.formatMoney(value, currency);
      if (out) return String(out);
    } catch {
      /* fall through */
    }
  }
  return `${currency} ${(value / 100).toFixed(2)}`;
}

/**
 * Verified-account gate. Denials are always ephemeral; on success the
 * billing user row is returned and nothing has been replied yet, so
 * the caller can still update the original message.
 */
async function gateUser(interaction, base) {
  const ctx = makeCtx(interaction, base, 'ephemeral');
  if (!auth || typeof auth.requireVerified !== 'function') {
    await ctx.reply(errorPanel('Billing is not available yet. Please try again later.'));
    return null;
  }
  return auth.requireVerified(ctx);
}

/** Admin gate with an ephemeral denial. Returns true when allowed. */
async function gateAdmin(interaction, base) {
  if (isAdmin(interaction.member, interaction.user && interaction.user.id, base.config)) {
    return true;
  }
  const ctx = makeCtx(interaction, base, 'ephemeral');
  await ctx.reply(errorPanel('You do not have permission to use this.', 'Access Denied'));
  return false;
}

async function dmUser(base, discordId, payload) {
  if (!discordId || !base.client || !base.client.users) return false;
  try {
    const user = await base.client.users.fetch(String(discordId));
    if (!user) return false;
    await user.send(payload);
    return true;
  } catch (_) {
    return false; // DMs closed — the panel update still happened.
  }
}

// ------------------------------------------------------------- admin panels

async function dashboardPayload(base) {
  const [stats, plans] = await Promise.all([
    store.getStats(),
    Promise.resolve(store.listPlans({})).catch(() => []),
  ]);
  return adminPanels.buildDashboardPanel({
    stats,
    plansCount: Array.isArray(plans) ? plans.length : 0,
    config: base.config,
  });
}

async function pendingTopupsPayload(base) {
  const topups = (await store.listPendingTopups()) || [];
  const enriched = [];
  for (const topup of topups) {
    let extra = {};
    try {
      const owner = await store.getUserById(topup.userId);
      if (owner) extra = { discordId: owner.discordId, username: owner.username };
    } catch (_) {
      /* owner lookup is best-effort */
    }
    enriched.push({ ...topup, ...extra });
  }
  return adminPanels.buildPendingTopupsPanel(enriched, base.config);
}

// -------------------------------------------------------------- components

async function handleBillingComponent(interaction, base) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith('bill:')) return false;

  const parts = customId.split(':');
  const action = parts[1] || '';
  const arg = parts[2];
  let mode = 'ephemeral';

  try {
    // Plan wizard + plan admin buttons live in commands/plan.js
    // (it does its own admin check; modals must not be pre-deferred).
    if (action.startsWith('plan') && planCommand && planCommand.handlePlanButton) {
      await planCommand.handlePlanButton(interaction, base);
      return true;
    }

    if (ADMIN_ACTIONS.has(action) && !(await gateAdmin(interaction, base))) {
      return true;
    }

    switch (action) {
      // ------------------------------------------------ modal openers
      // showModal must be the first response — no reply/defer before.
      case 'register':
        await interaction.showModal(auth.buildRegisterModal());
        return true;
      case 'verify':
        await interaction.showModal(auth.buildVerifyModal());
        return true;
      case 'topup':
        await interaction.showModal(shop.buildTopupModal());
        return true;
      case 'redeem':
        await interaction.showModal(shop.buildRedeemModal());
        return true;

      // ------------------------------------------------------ account
      case 'resend': {
        const ctx = makeCtx(interaction, base, 'ephemeral');
        const user = auth.currentUser ? await auth.currentUser(ctx) : null;
        if (!user) {
          await ctx.reply(auth.registerPanel(ctx));
          return true;
        }
        if (auth.isSuspended(user)) {
          await ctx.reply(auth.suspendedPanel());
          return true;
        }
        if (auth.isFullyVerified(user, base.config)) {
          await ctx.reply(
            auth.accountPanel(ctx, user, await Promise.resolve(store.getWallet(user.id)).catch(() => null)),
          );
          return true;
        }
        await ctx.defer();
        const result = await auth.resendOtp(ctx, user);
        if (!result.ok && result.retryAfterSec) {
          await ctx.reply(
            auth.verifyPanel(
              ctx,
              user,
              `Please wait ${result.retryAfterSec}s before requesting a new code.`,
            ),
          );
        } else if (result.ok) {
          await ctx.reply(
            auth.verifyPanel(ctx, user, 'A new verification code was sent.'),
          );
        } else {
          await ctx.reply(
            auth.verifyPanel(
              ctx,
              user,
              'We could not send a code — check your DMs are open and try again.',
            ),
          );
        }
        return true;
      }

      case 'account': {
        const ctx = makeCtx(interaction, base, 'ephemeral');
        const user = auth.currentUser ? await auth.currentUser(ctx) : null;
        if (!user) {
          await ctx.reply(auth.registerPanel(ctx));
          return true;
        }
        if (auth.isSuspended(user)) {
          await ctx.reply(auth.suspendedPanel());
          return true;
        }
        const wallet = await Promise.resolve(store.getWallet(user.id)).catch(() => null);
        await ctx.reply(auth.accountPanel(ctx, user, wallet));
        return true;
      }

      // --------------------------------------------------------- shop
      case 'shop': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        await ctx.reply(await shop.buildShopPanel(ctx, user));
        return true;
      }

      case 'wallet': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        const ctx = makeCtx(interaction, base, 'ephemeral');
        await ctx.defer();
        await ctx.reply(await shop.buildWalletPanel(ctx, user));
        return true;
      }

      case 'buy':
      case 'shopselect': {
        const planId =
          action === 'shopselect'
            ? interaction.values && interaction.values[0]
            : arg;
        const user = await gateUser(interaction, base);
        if (!user) return true;
        const ctx = makeCtx(interaction, base, 'ephemeral');
        await ctx.defer();
        const plan = await store.getPlan(planId);
        if (!plan) {
          await ctx.reply(errorPanel(`Plan #${esc(planId)} was not found.`, 'Plan Not Found'));
          return true;
        }
        await ctx.reply(await shop.buildBuyConfirmPanel(ctx, user, plan));
        return true;
      }

      case 'buyconfirm': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        const result = await shop.buyPlan(ctx, user, arg);
        if (result && result.panel) await ctx.reply(result.panel);
        return true;
      }

      case 'renew': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        const ctx = makeCtx(interaction, base, 'ephemeral');
        await ctx.defer();
        const service = await store.getService(arg);
        if (!service || String(service.userId) !== String(user.id)) {
          await ctx.reply(
            errorPanel(`Service #${esc(arg)} was not found on your account.`, 'Service Not Found'),
          );
          return true;
        }
        await ctx.reply(await shop.buildRenewConfirmPanel(ctx, user, service));
        return true;
      }

      case 'renewconfirm': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        const result = await shop.renewService(ctx, user, arg);
        if (result && result.panel) await ctx.reply(result.panel);
        return true;
      }

      case 'cancel': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        await ctx.reply(
          panel({
            title: 'Cancelled',
            body: 'Nothing was charged. Pick up where you left off:',
            buttons: [
              { id: 'bill:shop', label: 'Shop', style: 'primary' },
              { id: 'bill:services', label: 'My Services', style: 'secondary' },
              { id: 'bill:wallet', label: 'Wallet', style: 'secondary' },
            ],
            footer: 'Its2Pawan',
          }),
        );
        return true;
      }

      // ------------------------------------------------------ payments
      case 'gateway': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        const gatewayId = interaction.values && interaction.values[0];
        const amountMinor = Number.parseInt(arg, 10);
        const currencyCode = parts[3] || 'INR';
        if (!gatewayId || !Number.isInteger(amountMinor) || amountMinor <= 0) {
          await ctx.reply(errorPanel('Invalid payment selection. Start again with `+wallet topup 100`.'));
          return true;
        }
        await ctx.reply(
          await paymentFlow.createGatewayPayment(ctx, user, gatewayId, amountMinor, currencyCode),
        );
        return true;
      }

      case 'paycheck': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        await ctx.reply(await paymentFlow.checkPaymentFlow(ctx, user, arg));
        return true;
      }

      case 'currency': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        const code = interaction.values && interaction.values[0];
        await ctx.reply(
          code
            ? paymentFlow.setUserCurrencyPanel(user, code)
            : paymentFlow.currencySelectPanel(user),
        );
        return true;
      }

      // ------------------------------------------------------ history
      case 'services':
      case 'orders':
      case 'invoices': {
        const user = await gateUser(interaction, base);
        if (!user) return true;
        const ctx = makeCtx(interaction, base, 'ephemeral');
        await ctx.defer();
        const builder =
          action === 'services'
            ? ordersCommands.buildServicesPanel
            : action === 'orders'
              ? ordersCommands.buildOrdersPanel
              : ordersCommands.buildInvoicesPanel;
        await ctx.reply(await builder(ctx, user));
        return true;
      }

      // -------------------------------------------------------- admin
      case 'dashboard':
      case 'admindashboard': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        await ctx.reply(await dashboardPayload(base));
        return true;
      }

      case 'topups':
      case 'admintopups': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        await ctx.reply(await pendingTopupsPayload(base));
        return true;
      }

      case 'topupapprove':
      case 'topupreject': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        const status = action === 'topupapprove' ? 'approved' : 'rejected';
        const topup = await store.reviewTopup(arg, {
          status,
          reviewedBy: String(interaction.user.id),
        });
        const owner = await Promise.resolve(store.getUserById(topup.userId)).catch(() => null);
        if (auth && auth.auditLog) {
          await auth.auditLog(
            ctx,
            `Top-up #${topup.id} ${status} (${money(ctx, topup.amountMinor)}) ` +
              `for user #${topup.userId} by <@${interaction.user.id}>`,
          );
        }
        if (owner) {
          await dmUser(
            base,
            owner.discordId,
            panel({
              title: status === 'approved' ? 'Top-Up Approved' : 'Top-Up Rejected',
              body:
                status === 'approved'
                  ? `**${money(ctx, topup.amountMinor)}** was added to your wallet.` +
                    (topup.balanceMinor !== undefined
                      ? `\nNew balance: **${money(ctx, topup.balanceMinor)}**`
                      : '')
                  : `Your top-up request of **${money(ctx, topup.amountMinor)}** was rejected. ` +
                    'Contact support if you already paid.',
              buttons: [{ id: 'bill:wallet', label: 'My Wallet', style: 'primary' }],
              footer: 'Billing · Its2Pawan',
            }),
          );
        }
        await ctx.reply(
          successPanel(
            `Top-up **#${topup.id}** (${money(ctx, topup.amountMinor)}) was **${status}**` +
              (owner ? ` for <@${owner.discordId}>.` : '.'),
            status === 'approved' ? 'Top-Up Approved' : 'Top-Up Rejected',
          ),
        );
        // Refresh the queue underneath when there is more to review.
        const pending = (await Promise.resolve(store.listPendingTopups()).catch(() => [])) || [];
        if (pending.length > 0 && typeof interaction.followUp === 'function') {
          await interaction.followUp(await pendingTopupsPayload(base));
        }
        return true;
      }

      case 'refundconfirm': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        if (!billingAdmin || typeof billingAdmin.doRefund !== 'function') {
          await ctx.reply(errorPanel('Refund is not available yet.'));
          return true;
        }
        await billingAdmin.doRefund(ctx, arg, parts[3] === '1');
        return true;
      }

      case 'usersuspend': {
        mode = 'update';
        const ctx = makeCtx(interaction, base, mode);
        await ctx.defer();
        if (!billingAdmin || typeof billingAdmin.toggleUserSuspend !== 'function') {
          await ctx.reply(errorPanel('User suspension is not available yet.'));
          return true;
        }
        await billingAdmin.toggleUserSuspend(ctx, arg);
        return true;
      }

      default:
        await makeCtx(interaction, base, 'ephemeral').reply(
          errorPanel(`Unknown billing action: \`${truncate(customId, 60)}\``, 'Unknown Action'),
        );
        return true;
    }
  } catch (err) {
    await sendError(interaction, mode, err, 'Billing action failed');
    return true;
  }
}

// ------------------------------------------------------------------ modals

function modalField(interaction, id) {
  try {
    return String(interaction.fields.getTextInputValue(id) || '').trim();
  } catch (_) {
    return '';
  }
}

async function handleBillingModal(interaction, base) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith('bill:')) return false;

  try {
    // Plan wizard steps (bill:planModal[2|3][:<id>]) — plan.js owns them.
    if (customId.startsWith('bill:planModal')) {
      if (planCommand && planCommand.handlePlanModal) {
        await planCommand.handlePlanModal(interaction, base);
      } else {
        await makeCtx(interaction, base, 'ephemeral').reply(
          errorPanel('Plan management is not available yet.'),
        );
      }
      return true;
    }

    const ctx = makeCtx(interaction, base, 'ephemeral');
    // Registration/OTP work can be slow — defer ephemerally first.
    await ctx.defer();

    switch (customId) {
      case 'bill:registerModal': {
        const result = await auth.registerAccount(ctx, {
          username: modalField(interaction, 'username'),
          email: modalField(interaction, 'email'),
          password: modalField(interaction, 'password'),
        });
        if (!result.ok) {
          await ctx.reply(
            panel({
              title: 'Registration Failed',
              body: result.error || 'We could not create your account. Please try again.',
              buttons: [{ id: 'bill:register', label: 'Try Again', style: 'primary' }],
              footer: 'Its2Pawan',
            }),
          );
          return true;
        }
        const sent = [];
        if (result.otp && result.otp.dmSent) sent.push('Discord DM');
        if (result.otp && result.otp.emailSent) sent.push('email');
        await ctx.reply(
          auth.verifyPanel(
            ctx,
            result.user,
            sent.length
              ? `✅ Account created — verification code sent via ${sent.join(' and ')}.`
              : '✅ Account created. Use Resend Code if no code arrives.',
          ),
        );
        return true;
      }

      case 'bill:verifyModal': {
        const user = auth.currentUser ? await auth.currentUser(ctx) : null;
        if (!user) {
          await ctx.reply(auth.registerPanel(ctx));
          return true;
        }
        if (auth.isSuspended(user)) {
          await ctx.reply(auth.suspendedPanel());
          return true;
        }
        const result = await auth.verifyOtp(ctx, user, modalField(interaction, 'code'));
        if (!result.ok) {
          await ctx.reply(auth.verifyPanel(ctx, user, `❌ ${result.error}`));
          return true;
        }
        if (result.fullyVerified) {
          await ctx.reply(
            panel({
              title: 'Account Verified',
              body:
                '✅ Verification complete — your account is fully active.\n\n' +
                'You can now use the shop, wallet and services.',
              buttons: [
                { id: 'bill:shop', label: 'Shop', style: 'primary' },
                { id: 'bill:wallet', label: 'Wallet', style: 'secondary' },
                { id: 'bill:services', label: 'My Services', style: 'secondary' },
              ],
              footer: 'Its2Pawan',
            }),
          );
          return true;
        }
        await ctx.reply(
          auth.verifyPanel(
            ctx,
            result.user || user,
            `✅ ${result.channel === 'email' ? 'Email' : 'Discord DM'} verified — one step remaining.`,
          ),
        );
        return true;
      }

      case 'bill:topupModal': {
        const user = await auth.requireVerified(ctx);
        if (!user) return true;
        const row = paymentFlow.userCurrencyRow(user.id);
        let amountMinor = null;
        try {
          amountMinor = currencyMod.parseAmountForCurrency(
            modalField(interaction, 'amount'),
            row.code,
          );
        } catch (_) { amountMinor = null; }
        if (!amountMinor || amountMinor <= 0) {
          await ctx.reply(
            errorPanel('Enter a valid amount greater than 0, e.g. `100` or `99.50`.', 'Invalid Amount'),
          );
          return true;
        }
        await ctx.reply(await paymentFlow.startTopup(ctx, user, amountMinor));
        return true;
      }

      case 'bill:redeemModal': {
        const user = await auth.requireVerified(ctx);
        if (!user) return true;
        const result = await shop.redeemForUser(ctx, user, modalField(interaction, 'code'));
        if (result && result.panel) await ctx.reply(result.panel);
        return true;
      }

      default:
        await ctx.reply(
          errorPanel(`Unknown billing modal: \`${truncate(customId, 60)}\``, 'Unknown Modal'),
        );
        return true;
    }
  } catch (err) {
    await sendError(interaction, 'ephemeral', err, 'Billing form failed');
    return true;
  }
}

module.exports = { handleBillingComponent, handleBillingModal, makeCtx };
