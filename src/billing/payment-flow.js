'use strict';

/**
 * Payment top-up flow orchestration (Paymenter-style, in Discord).
 *
 * Wallet balance is stored in INR minor units (paise). A user tops up
 * in their display currency (default INR | ₹); the gateway charges in
 * a currency it supports and the wallet is credited the INR value.
 *
 * Plain black-and-white Components V2 panels, Discord markdown only —
 * no container accent colour, no ANSI colour blocks.
 *
 * Credit: Its2Pawan
 */

const crypto = require('node:crypto');
const { panel, errorPanel } = require('../components/ui');
const store = require('./store');
const currency = require('./currency');
const gateways = require('./gateways');
const payments = require('./payments');
const panels = require('./payment-panels');
const shop = require('./shop');

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function userCurrencyRow(userId) {
  try {
    currency.ensureCurrencies();
    return currency.getUserCurrency(userId) || currency.getDefaultCurrency();
  } catch (_) {
    return { code: 'INR', symbol: '₹', rateToInr: 1, decimals: 2 };
  }
}

function fmt(minor, code) {
  try {
    return currency.formatCurrency(minor, code);
  } catch (_) {
    return `${code} ${(Number(minor) / 100).toFixed(2)}`;
  }
}

/** Balance display in the user's currency (wallet itself is INR). */
function balanceDisplay(userId) {
  const wallet = store.getWallet(userId);
  const balanceInr = wallet ? wallet.balanceMinor : 0;
  const row = userCurrencyRow(userId);
  const code = pick(row, 'code') || 'INR';
  if (code === 'INR') return fmt(balanceInr, 'INR');
  const converted = currency.convertFromInr(balanceInr, code);
  return `${fmt(converted, code)} (${fmt(balanceInr, 'INR')})`;
}

/**
 * Step 1: amount entered -> gateway select panel.
 * amountMinor is in the user's display currency.
 */
async function startTopup(ctx, user, amountMinor) {
  currency.ensureCurrencies();
  payments.ensurePayments();
  const row = userCurrencyRow(user.id);
  const code = pick(row, 'code') || 'INR';
  const creditMinor = currency.convertToInr(amountMinor, code);
  if (!creditMinor || creditMinor <= 0) {
    return errorPanel('Amount is too small after currency conversion.', 'Invalid Amount');
  }

  const enabled = gateways.enabledGateways();
  const meta = gateways.GATEWAY_META || {};
  const list = enabled
    .filter((id) => id !== 'manual')
    .map((id) => ({ id, label: (meta[id] && meta[id].label) || id }));

  return panels.buildGatewaySelectPanel({
    amountDisplay: fmt(amountMinor, code),
    amountMinor,
    currency: code,
    creditDisplay: fmt(creditMinor, 'INR'),
    gateways: list,
    manualAvailable: true,
    upiId: ctx.config && ctx.config.upiId,
    selectId: `bill:gateway:${amountMinor}:${code}`,
  });
}

/**
 * Step 2: gateway picked -> create payment, return payment panel.
 * Manual falls back to the existing admin-approved UPI top-up.
 */
async function createGatewayPayment(ctx, user, gatewayId, amountMinor, currencyCode) {
  const code = String(currencyCode || 'INR').toUpperCase();
  const creditMinor = currency.convertToInr(amountMinor, code);

  if (gatewayId === 'manual') {
    const result = await shop.requestTopup(ctx, user, creditMinor, 'Manual UPI top-up');
    return result.panel;
  }

  if (!gateways.isGatewayEnabled(gatewayId)) {
    return errorPanel(
      `**${gatewayId}** is not configured by the admin yet. Pick another gateway or manual UPI.`,
      'Gateway Disabled',
    );
  }

  // Charge in the user's currency when the gateway supports it,
  // otherwise charge the INR value.
  let chargeMinor = amountMinor;
  let chargeCurrency = code;
  if (!gateways.gatewaySupportsCurrency(gatewayId, code)) {
    chargeMinor = creditMinor;
    chargeCurrency = 'INR';
  }

  const reference = `topup-${user.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const created = await gateways.createPayment(gatewayId, {
    amountMinor: chargeMinor,
    currency: chargeCurrency,
    reference,
    description: `Wallet top-up ${fmt(creditMinor, 'INR')} — Its2Pawan`,
    customer: {
      name: user.username || undefined,
      email: user.email || undefined,
    },
    returnUrl:
      (ctx.config && ctx.config.paymentReturnUrl) || undefined,
  });

  const gatewayOrderId = String(
    pick(created, 'gatewayOrderId', 'gateway_order_id', 'id'),
  );
  const { payment } = payments.createPaymentRecord({
    userId: user.id,
    gateway: gatewayId,
    gatewayOrderId,
    amountMinor: chargeMinor,
    currency: chargeCurrency,
    creditMinor,
    paymentUrl: pick(created, 'paymentUrl', 'payment_url', 'url') || null,
    qrUrl: pick(created, 'qrUrl', 'qr_url') || null,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  });

  const meta = gateways.GATEWAY_META || {};
  return panels.buildPaymentPanel({
    payment,
    gatewayLabel: (meta[gatewayId] && meta[gatewayId].label) || gatewayId,
    amountDisplay: fmt(chargeMinor, chargeCurrency),
    creditDisplay: fmt(creditMinor, 'INR'),
  });
}

/**
 * Step 3: "Check payment" — poll the gateway, credit once on paid.
 */
async function checkPaymentFlow(ctx, user, paymentId) {
  const payment = payments.getPayment(paymentId);
  if (!payment || Number(pick(payment, 'userId', 'user_id')) !== Number(user.id)) {
    return errorPanel('Payment not found on your account.', 'Payment Not Found');
  }

  const status = pick(payment, 'status');
  const creditMinor = pick(payment, 'creditMinor', 'credit_minor');
  const amountMinor = pick(payment, 'amountMinor', 'amount_minor');
  const payCurrency = pick(payment, 'currency') || 'INR';
  const amountDisplay = fmt(amountMinor, payCurrency);
  const creditDisplay = fmt(creditMinor, 'INR');

  if (status === 'paid' || pick(payment, 'creditedAt', 'credited_at')) {
    return panels.buildPaymentReceiptPanel({
      payment,
      amountDisplay,
      creditDisplay,
      balanceDisplay: balanceDisplay(user.id),
    });
  }

  const gatewayId = pick(payment, 'gateway');
  const orderId = pick(payment, 'gatewayOrderId', 'gateway_order_id');
  let result;
  try {
    result = await gateways.checkPayment(gatewayId, orderId);
  } catch (err) {
    return errorPanel(
      `Could not verify with **${gatewayId}** right now: ${err.message}\n> Your balance is unchanged. Try **Check Payment** again in a minute.`,
      'Verification Failed',
    );
  }

  const settled = payments.settlePaymentFromGateway(
    gatewayId,
    orderId,
    result.status,
    result.rawStatus || result.status,
  );
  const fresh = pick(settled, 'payment') || payments.getPayment(paymentId);

  if (result.status === 'paid') {
    const receipt = panels.buildPaymentReceiptPanel({
      payment: fresh,
      amountDisplay,
      creditDisplay,
      balanceDisplay: balanceDisplay(user.id),
    });
    // DM confirmation (best effort).
    try {
      const discordId = pick(user, 'discordId', 'discord_id');
      if (discordId && ctx.client && ctx.client.users) {
        const discordUser = await ctx.client.users.fetch(String(discordId));
        if (discordUser) await discordUser.send(receipt);
      }
    } catch (_) { /* DMs closed */ }
    return receipt;
  }

  return panels.buildPaymentStatusPanel({
    payment: fresh,
    status: result.status,
    amountDisplay,
    creditDisplay,
  });
}

/** Currency select panel for a user. */
function currencySelectPanel(user) {
  currency.ensureCurrencies();
  const row = userCurrencyRow(user.id);
  return panels.buildCurrencyPanel({
    currencies: currency.listCurrencies({ enabledOnly: true }),
    currentCode: pick(row, 'code') || 'INR',
    selectId: 'bill:currency',
  });
}

function setUserCurrencyPanel(user, code) {
  currency.ensureCurrencies();
  const row = currency.setUserCurrency(user.id, code);
  const finalCode = pick(row, 'code') || String(code).toUpperCase();
  return panel({
    title: 'Currency Updated',
    body: [
      `> Display currency is now **${finalCode}**`,
      '',
      `Wallet balance: **${balanceDisplay(user.id)}**`,
      '-# Wallet is stored in INR | ₹. Prices convert at the admin-set rate.',
    ].join('\n'),
    buttons: [
      { id: 'bill:wallet', label: 'My Wallet', style: 'primary' },
      { id: 'bill:shop', label: 'Shop', style: 'secondary' },
    ],
    footer: 'Billing · Its2Pawan',
  });
}

module.exports = {
  startTopup,
  createGatewayPayment,
  checkPaymentFlow,
  currencySelectPanel,
  setUserCurrencyPanel,
  balanceDisplay,
  userCurrencyRow,
  fmt,
};
