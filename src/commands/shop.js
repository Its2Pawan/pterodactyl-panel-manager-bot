'use strict';

/**
 * /shop — browse server plans and start a purchase.
 *
 * Hybrid slash + prefix:
 *   +shop          plan list (select menu bill:shopselect + Buy buttons)
 *   +shop 3        buy-confirmation panel for plan #3
 *   /shop plan:3   same, via slash
 *
 * The actual purchase (atomic wallet deduction, order/invoice,
 * server provisioning, auto-refund on failure) lives in
 * src/billing/shop.js buyPlan() and is triggered by the
 * bill:buyconfirm:<planId> button in the billing interactions handler.
 *
 * Credit: Its2Pawan
 */

const { panel, errorPanel } = require('../components/ui');
const { requireVerified } = require('../billing/auth');
const store = require('../billing/store');
const shop = require('../billing/shop');

module.exports = {
  name: 'shop',
  description: 'Browse server plans and buy one with your wallet balance',
  aliases: ['store', 'plans'],
  options: [
    {
      name: 'plan',
      type: 'integer',
      description: 'Plan ID to review and buy (omit to list all plans)',
      required: false,
    },
  ],

  async execute(ctx) {
    // Verified-account gate first; it replies itself when it fails.
    const user = await requireVerified(ctx);
    if (!user) return;

    try {
      await ctx.defer();

      const args = Array.isArray(ctx.args) ? ctx.args : [];
      let planId = ctx.options.getInteger('plan');
      if (planId === null || planId === undefined || Number.isNaN(planId)) {
        const fromArgs = parseInt(args[0], 10);
        planId = Number.isNaN(fromArgs) ? null : fromArgs;
      }

      if (planId === null) {
        await ctx.reply(await shop.buildShopPanel(ctx, user));
        return;
      }

      const plan = await store.getPlan(planId);
      if (!plan) {
        await ctx.reply(
          panel({
            title: 'Plan Not Found',
            body: `Plan **#${planId}** does not exist. Pick one from the shop list.`,
            buttons: [{ id: 'bill:shop', label: 'Open Shop', style: 'primary' }],
            footer: 'Credit: Its2Pawan',
          }),
        );
        return;
      }
      if (plan.active === 0 || plan.active === false) {
        await ctx.reply(
          panel({
            title: 'Plan Unavailable',
            body: `Plan **#${plan.id}** is not available for purchase right now.`,
            buttons: [{ id: 'bill:shop', label: 'Open Shop', style: 'primary' }],
            footer: 'Credit: Its2Pawan',
          }),
        );
        return;
      }

      await ctx.reply(await shop.buildBuyConfirmPanel(ctx, user, plan));
    } catch (err) {
      await ctx.reply(errorPanel(`Shop error: ${(err && err.message) || err}`));
    }
  },
};
