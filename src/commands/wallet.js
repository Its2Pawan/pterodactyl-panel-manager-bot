'use strict';

/**
 * /wallet — balance, history, manual UPI top-up, redeem codes.
 *
 * Hybrid slash + prefix:
 *   +wallet                    balance + recent transactions
 *   +wallet history            last 15 transactions
 *   +wallet topup 100          manual top-up request for 100
 *   +wallet topup              (slash) opens the top-up modal
 *   +wallet redeem CODE        redeem a code
 *   +wallet redeem             (slash) opens the redeem modal
 *
 * Top-ups are MANUAL: the user pays via UPI, an admin verifies and
 * approves with bill:topupapprove:<id> / bill:topupreject:<id>.
 * There is no payment gateway involved.
 *
 * Credit: Its2Pawan
 */

const { panel, errorPanel } = require('../components/ui');
const { requireVerified } = require('../billing/auth');
const { parseAmountToMinor } = require('../billing/format');
const shop = require('../billing/shop');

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
};

function usagePanel(ctx) {
  const prefix = (ctx.config && ctx.config.prefix) || '+';
  return panel({
    title: 'Wallet — Usage',
    body: [
      `\`${prefix}wallet\` — balance + recent transactions`,
      `\`${prefix}wallet history\` — transaction history`,
      `\`${prefix}wallet topup 100\` — request a manual UPI top-up of 100`,
      `\`${prefix}wallet redeem CODE\` — redeem a code`,
      '',
      'Slash works too: `/wallet action:topup amount:100`.',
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
  description: 'Wallet: balance, history, manual UPI top-up and redeem codes',
  aliases: ['bal', 'balance'],
  options: [
    {
      name: 'action',
      type: 'string',
      description: 'balance | history | topup | redeem',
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
        const amountMinor = parseAmount(rawAmount);
        if (amountMinor === null) {
          await ctx.reply(
            errorPanel(
              'Enter a valid amount greater than 0, e.g. `+wallet topup 100` or `+wallet topup 99.50`.',
              'Invalid Amount',
            ),
          );
          return;
        }
        await ctx.defer();
        const note = args.slice(2).join(' ').trim() || null;
        const result = await shop.requestTopup(ctx, user, amountMinor, note);
        await ctx.reply(result.panel);
        return;
      }

      if (action === 'redeem') {
        // Prefix "+wallet redeem CODE" lands CODE in the amount slot
        // (options are positional), so accept it from either place.
        const code = (
          ctx.options.getString('code') ||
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
