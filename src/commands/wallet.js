'use strict';

/**
 * /wallet — balance, history, gateway/manual top-up, currency, redeem codes.
 *
 * Hybrid slash + prefix:
 *   +wallet                    balance + recent transactions
 *   +wallet history            last 15 transactions
 *   +wallet topup 100          manual top-up request for 100
 *   +wallet topup              (slash) opens the top-up modal
 *   +wallet redeem CODE        redeem a code
 *   +wallet redeem             (slash) opens the redeem modal
 *
 * Top-ups go through payment gateways (Razorpay / Stripe / Adyen /
 * FamGateway) when the admin configured them, with manual UPI +
 * admin approval as fallback. Amount is entered in the user's
 * display currency (default INR | ₹); wallet credit is INR paise.
 *
 * Credit: Its2Pawan
 */

const { panel, errorPanel } = require('../components/ui');
const { requireVerified } = require('../billing/auth');
const { parseAmountToMinor } = require('../billing/format');
const shop = require('../billing/shop');
const paymentFlow = require('../billing/payment-flow');
const currencyMod = require('../billing/currency');

const ACTIONS = {
  balance: 'balance',
  bal: 'balance',
  history: 'history',
  hist: 'history',
  transactions: 'history',
  tx: 'history',
  topup: 'topup',
  'top-up': 'topup',
  add: 'topup',
  redeem: 'redeem',
  code: 'redeem',
  currency: 'currency',
  curr: 'currency',
};

function usagePanel(ctx) {
  const prefix = (ctx.config && ctx.config.prefix) || '+';
  return panel({
    title: 'Wallet — Usage',
    body: [
      `\`${prefix}wallet\` — balance + recent transactions`,
      `\`${prefix}wallet history\` — transaction history`,
      `\`${prefix}wallet topup 100\` — top up 100 via gateway or manual UPI`,
      `\`${prefix}wallet redeem CODE\` — redeem a code`,
      `\`${prefix}wallet currency [USD]\` — display currency (default INR | ₹)`,
      '',
      'Slash works too: `/wallet action:topup amount:100`, `/wallet action:currency code:USD`.',
    ].join('\n'),
    buttons: [
      { id: 'bill:topup', label: 'Top Up', style: 'primary' },
      { id: 'bill:redeem', label: 'Redeem Code', style: 'secondary' },
      { id: 'bill:shop', label: 'Shop', style: 'success' },
    ],
    footer: 'Credit: Its2Pawan',
  });
}

/** Parse a user-typed amount into minor units; null when invalid. */
function parseAmount(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  let minor;
  try {
    minor = parseAmountToMinor(String(raw).trim());
  } catch (_) {
    return null;
  }
  minor = Number(minor);
  return Number.isInteger(minor) && minor > 0 ? minor : null;
}

/** Show a modal when this is a fresh slash interaction; true if shown. */
async function tryShowModal(ctx, modal) {
  const interaction = ctx.interaction;
  if (
    ctx.source === 'slash' &&
    interaction &&
    typeof interaction.showModal === 'function' &&
    !interaction.deferred &&
    !interaction.replied
  ) {
    await interaction.showModal(modal);
    return true;
  }
  return false;
}

module.exports = {
  name: 'wallet',
  description: 'Wallet: balance, history, gateway top-up, currency and redeem codes',
  aliases: ['bal', 'balance'],
  options: [
    {
      name: 'action',
      type: 'string',
      description: 'balance | history | topup | redeem | currency',
      required: false,
    },
    {
      name: 'amount',
      type: 'string',
      description: 'Top-up amount, e.g. 100 or 99.50 (for action:topup)',
      required: false,
    },
    {
      name: 'code',
      type: 'string',
      description: 'Currency code for action:currency, e.g. USD (blank = picker)',
      required: false,
    },
    {
      name: 'redeemcode',
      type: 'string',
      description: 'Redeem code (for action:redeem)',
      required: false,
    },
  ],

  async execute(ctx) {
    const args = Array.isArray(ctx.args) ? ctx.args : [];
    const rawAction = String(
      ctx.options.getString('action') || args[0] || 'balance',
    )
      .trim()
      .toLowerCase();
    const action = ACTIONS[rawAction];

    // Verified-account gate first; it replies itself when it fails.
    const user = await requireVerified(ctx);
    if (!user) return;

    if (!action) {
      await ctx.reply(usagePanel(ctx));
      return;
    }

    try {
      if (action === 'topup') {
        const rawAmount = ctx.options.getString('amount') || args[1];
        if (!rawAmount) {
          // Slash with no amount -> modal. Prefix cannot show modals.
          if (await tryShowModal(ctx, shop.buildTopupModal())) return;
          await ctx.reply(usagePanel(ctx));
          return;
        }
        const row = paymentFlow.userCurrencyRow(user.id);
        let amountMinor = null;
        try {
          amountMinor = currencyMod.parseAmountForCurrency(rawAmount, row.code);
        } catch (_) { amountMinor = null; }
        if (!amountMinor || amountMinor <= 0) amountMinor = parseAmount(rawAmount);
        if (amountMinor === null || amountMinor <= 0) {
          await ctx.reply(
            errorPanel(
              'Enter a valid amount greater than 0, e.g. `+wallet topup 100` or `+wallet topup 99.50`.',
              'Invalid Amount',
            ),
          );
          return;
        }
        await ctx.defer();
        await ctx.reply(await paymentFlow.startTopup(ctx, user, amountMinor));
        return;
      }

      if (action === 'redeem') {
        // Prefix "+wallet redeem CODE" lands CODE in the amount slot
        // (options are positional), so accept it from either place.
        const code = (
          ctx.options.getString('redeemcode') ||
          args[1] ||
          ctx.options.getString('amount') ||
          ''
        ).trim();
        if (!code) {
          if (await tryShowModal(ctx, shop.buildRedeemModal())) return;
          await ctx.reply(usagePanel(ctx));
          return;
        }
        await ctx.defer();
        const result = await shop.redeemForUser(ctx, user, code);
        await ctx.reply(result.panel);
        return;
      }

      if (action === 'currency') {
        const code = (ctx.options.getString('code') || args[1] || '').trim().toUpperCase();
        await ctx.defer();
        if (!code) {
          await ctx.reply(paymentFlow.currencySelectPanel(user));
          return;
        }
        try {
          await ctx.reply(paymentFlow.setUserCurrencyPanel(user, code));
        } catch (err) {
          await ctx.reply(errorPanel(err.message, 'Currency'));
        }
        return;
      }

      // balance / history
      await ctx.defer();
      await ctx.reply(
        await shop.buildWalletPanel(ctx, user, { history: action === 'history' }),
      );
    } catch (err) {
      await ctx.reply(
        errorPanel(`Wallet error: ${(err && err.message) || err}`),
      );
    }
  },
};
