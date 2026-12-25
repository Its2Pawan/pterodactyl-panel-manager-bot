'use strict';

/**
 * Billing account commands — register / verify / account.
 *
 * Hybrid slash + '+' prefix, Components V2 panels throughout.
 * Buttons/modals (handled by the interaction handler):
 *   bill:register      button → opens bill:registerModal
 *   bill:registerModal modal  → fields username, email, password
 *   bill:verify        button → opens bill:verifyModal
 *   bill:verifyModal   modal  → field code
 *   bill:resend        button → resend OTP (60s cooldown)
 *   bill:shop / bill:wallet / bill:services — account shortcuts
 *
 * Core logic lives in src/billing/auth.js.
 * Credit: Its2Pawan
 */

const { panel } = require('../components/ui');
const auth = require('../billing/auth');

function getStore(ctx) {
  if (ctx && ctx.store) return ctx.store;
  try {
    // eslint-disable-next-line global-require
    return require('../billing/store');
  } catch {
    return null;
  }
}

async function walletOf(ctx, user) {
  const store = getStore(ctx);
  if (!store || !user) return null;
  try {
    return (await store.getWallet(user.id)) || null;
  } catch {
    return null;
  }
}

/** Existing-account reply: suspended → block, else account panel. */
async function replyExisting(ctx, user) {
  if (auth.isSuspended(user)) return ctx.reply(auth.suspendedPanel());
  return ctx.reply(auth.accountPanel(ctx, user, await walletOf(ctx, user)));
}

const registerCommand = {
  name: 'register',
  description: 'Create your panel + billing account',
  aliases: ['signup', 'join'],
  options: [],
  async execute(ctx) {
    const existing = await auth.currentUser(ctx);
    if (existing) return replyExisting(ctx, existing);

    // Slash: open the modal straight away (must be the first response).
    const interaction = ctx.interaction;
    if (
      ctx.source === 'slash' &&
      interaction &&
      typeof interaction.showModal === 'function' &&
      !interaction.deferred &&
      !interaction.replied
    ) {
      return interaction.showModal(auth.buildRegisterModal());
    }

    // Prefix (or fallback): button panel.
    return ctx.reply(auth.registerPanel(ctx));
  },
};

const verifyCommand = {
  name: 'verify',
  description: 'Verify your account with the OTP code',
  aliases: ['otp'],
  options: [
    {
      name: 'code',
      type: 'string',
      description: 'The 6-digit code sent to your DM / email',
      required: false,
    },
  ],
  async execute(ctx) {
    const user = await auth.currentUser(ctx);
    if (!user) return ctx.reply(auth.registerPanel(ctx));
    if (auth.isSuspended(user)) return ctx.reply(auth.suspendedPanel());
    if (auth.isFullyVerified(user, ctx.config)) {
      return replyExisting(ctx, user);
    }

    const code =
      (ctx.options && ctx.options.getString('code')) ||
      (ctx.args && ctx.args[0]) ||
      null;

    if (!code) return ctx.reply(auth.verifyPanel(ctx, user));

    const result = await auth.verifyOtp(ctx, user, code);
    if (!result.ok) {
      return ctx.reply(
        auth.verifyPanel(ctx, user, `❌ ${result.error}`),
      );
    }
    if (result.fullyVerified) {
      return ctx.reply(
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
    }
    return ctx.reply(
      auth.verifyPanel(
        ctx,
        result.user || user,
        `✅ ${result.channel === 'email' ? 'Email' : 'Discord DM'} verified — one step remaining.`,
      ),
    );
  },
};

const accountCommand = {
  name: 'account',
  description: 'Show your account, verification status and wallet balance',
  aliases: ['profile', 'me'],
  options: [],
  async execute(ctx) {
    const user = await auth.currentUser(ctx);
    if (!user) return ctx.reply(auth.registerPanel(ctx));
    if (auth.isSuspended(user)) return ctx.reply(auth.suspendedPanel());
    return ctx.reply(auth.accountPanel(ctx, user, await walletOf(ctx, user)));
  },
};

module.exports = [registerCommand, verifyCommand, accountCommand];
