'use strict';

/**
 * Payment panels (Components V2) — gateway select, checkout,
 * receipt, status, currency select and gateway/currency admin.
 *
 * Pure builders: they take already-fetched data and return a
 * ready-to-send payload from src/components/ui.js panel().
 *
 * Style (Pawan's rule): plain black-and-white premium. The
 * container never gets an accent colour and no ANSI colour
 * blocks are used — Discord markdown only: headings, bold,
 * inline code, blockquote, separators and the "-#" footer.
 *
 * Interaction IDs emitted here:
 *   bill:gateway[:<amountMinor>:<currency>]  gateway select
 *        (selectId is caller-supplied; default 'bill:gateway',
 *         option values are gateway ids, 'manual' = manual UPI)
 *   bill:currency[...]                       currency select
 *        (selectId optional; default 'bill:currency',
 *         option values are currency codes)
 *   bill:paycheck:<paymentId>                Check Payment button
 *   bill:wallet / bill:shop / bill:topup     existing shortcuts
 *   bill:admindashboard                      admin back button
 *
 * Credit: Its2Pawan
 */

const { panel } = require('../components/ui');
const format = require('./format');

// ---------------------------------------------------------------- helpers

/** Plain single-line text; backticks/newlines cannot break markdown. */
function text(value, fallback = '') {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value).replace(/[`\r\n]+/g, ' ').trim() || fallback;
}

/** Inline code span: `value`. */
function code(value, fallback = '—') {
  return `\`${text(value, fallback)}\``;
}

/** Blockquote lines: "> line" for each entry, empties dropped. */
function quote(lines) {
  return lines
    .filter((line) => line !== null && line !== undefined && line !== '')
    .map((line) => `> ${line}`)
    .join('\n');
}

function firstOf(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== null && obj[key] !== undefined && obj[key] !== '') {
      return obj[key];
    }
  }
  return undefined;
}

function paymentIdOf(payment) {
  return firstOf(payment, ['id', 'paymentId', 'payment_id']);
}

function statusOf(payment, status) {
  return text(status || firstOf(payment, ['status', 'state']), 'pending')
    .toLowerCase();
}

/** Display string for an amount: caller's display wins, else format. */
function amountText(display, minor, currency) {
  if (display) return text(display);
  if (minor !== null && minor !== undefined && Number.isFinite(Number(minor))) {
    return format.formatMoney(Number(minor), currency || 'INR');
  }
  return '—';
}

/** Expiry/paid timestamp (ISO string or epoch s/ms) as inline code. */
function timeCode(value) {
  if (value === null || value === undefined || value === '') return null;
  let date = null;
  if (typeof value === 'number' || /^\d+$/.test(String(value).trim())) {
    const n = Number(value);
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    date = new Date(value);
  }
  if (Number.isNaN(date.getTime())) return code(value);
  return code(format.formatDate(date.toISOString()));
}

function expiryOf(payment) {
  return firstOf(payment, [
    'expiresAt',
    'expires_at',
    'expiry',
    'expiryAt',
    'validTill',
    'valid_till',
  ]);
}

function gatewayNameOf(payment, gatewayLabel) {
  return text(
    gatewayLabel ||
      firstOf(payment, ['gatewayLabel', 'gateway', 'gatewayId', 'provider']),
    '',
  );
}

/** Shared blockquote detail lines for a payment. */
function paymentQuote(payment, { amountDisplay, creditDisplay, gatewayLabel, status } = {}) {
  const currency = firstOf(payment, ['currency', 'currencyCode']) || 'INR';
  const lines = [
    `**Amount** ${amountText(
      amountDisplay,
      firstOf(payment, ['amountMinor', 'amount_minor']),
      currency,
    )}`,
  ];
  const credit = amountText(
    creditDisplay,
    firstOf(payment, ['creditMinor', 'credit_minor']),
    currency,
  );
  if (creditDisplay || firstOf(payment, ['creditMinor', 'credit_minor']) !== undefined) {
    lines.push(`**Wallet credit** ${credit}`);
  }
  const gateway = gatewayNameOf(payment, gatewayLabel);
  if (gateway) lines.push(`**Gateway** ${gateway}`);
  const id = paymentIdOf(payment);
  if (id !== undefined) lines.push(`**Payment ID** ${code(id)}`);
  lines.push(`**Status** ${code(statusOf(payment, status))}`);
  const expiry = timeCode(expiryOf(payment));
  if (expiry) lines.push(`**Expires** ${expiry}`);
  return quote(lines);
}

const walletButton = { id: 'bill:wallet', label: 'Wallet', style: 'secondary' };
const backToWalletButton = {
  id: 'bill:wallet',
  label: 'Cancel / Back',
  style: 'secondary',
};

// ------------------------------------------------------------ gateway pick

/**
 * Choose how to pay a top-up.
 * @param {{amountDisplay?: string, amountMinor?: number, currency?: string,
 *          gateways?: Array<{id: string, label: string, description?: string}>,
 *          manualAvailable?: boolean, upiId?: string,
 *          selectId?: string}} opts
 *        selectId defaults to 'bill:gateway'; the parent may encode
 *        the amount as `bill:gateway:<amountMinor>:<currency>`.
 */
function buildGatewaySelectPanel({
  amountDisplay,
  amountMinor,
  currency = 'INR',
  gateways,
  manualAvailable,
  upiId,
  selectId = 'bill:gateway',
} = {}) {
  const code3 = text(currency, 'INR').toUpperCase();
  const options = (Array.isArray(gateways) ? gateways : [])
    .filter((gateway) => gateway && (gateway.id || gateway.value))
    .map((gateway) => ({
      label: text(gateway.label || gateway.name || gateway.id, 'Gateway'),
      value: String(gateway.id || gateway.value),
      description: gateway.description
        ? text(gateway.description)
        : undefined,
    }));

  if (manualAvailable && !options.some((option) => option.value === 'manual')) {
    options.push({
      label: 'Manual UPI',
      value: 'manual',
      description: upiId
        ? `Pay to ${text(upiId)}`
        : 'Pay manually, admin verifies',
    });
  }

  const lines = [
    `**Amount** ${amountText(amountDisplay, amountMinor, code3)}`,
    `**Currency** ${code(code3)}`,
  ];
  if (manualAvailable && upiId) lines.push(`**UPI ID** ${code(upiId)}`);

  const body = options.length
    ? [
        quote(lines),
        '',
        'Choose a payment method below to continue.',
      ].join('\n')
    : [
        quote(lines),
        '',
        '**No payment method is available right now.**',
        'Please contact an admin or try again later.',
      ].join('\n');

  return panel({
    title: 'Add Funds',
    body,
    selects: options.length
      ? [
          {
            id: selectId || 'bill:gateway',
            placeholder: 'Choose payment method',
            options,
          },
        ]
      : [],
    buttons: [backToWalletButton],
    footer: 'Payment is credited to your wallet after verification. Credit: Its2Pawan',
  });
}

// ---------------------------------------------------------------- checkout

/**
 * Checkout panel for one created payment: pay link button, QR
 * media when the gateway gave one, Check Payment + Cancel/Back.
 * @param {{payment: object, gatewayLabel?: string,
 *          amountDisplay?: string, creditDisplay?: string}} opts
 *        payment fields used (aliases accepted): id, status,
 *        paymentUrl/checkoutUrl/url, qrUrl, expiresAt, upiId.
 */
function buildPaymentPanel({
  payment = {},
  gatewayLabel,
  amountDisplay,
  creditDisplay,
} = {}) {
  const id = paymentIdOf(payment);
  const payUrl = firstOf(payment, [
    'paymentUrl',
    'payment_url',
    'checkoutUrl',
    'checkout_url',
    'redirectUrl',
    'url',
    'link',
  ]);
  const qrUrl = firstOf(payment, ['qrUrl', 'qr_url', 'qrCodeUrl', 'qr']);
  const upiId = firstOf(payment, ['upiId', 'upi_id']);

  const instructions = [];
  if (payUrl) instructions.push('Open the payment link below and complete the payment.');
  if (qrUrl) instructions.push('Or scan the QR code with your UPI app.');
  if (upiId) instructions.push(`Pay to UPI ID ${code(upiId)} and keep the screenshot ready.`);
  if (!payUrl && !qrUrl && !upiId) {
    instructions.push('Complete the payment with the gateway, then check the status below.');
  }
  instructions.push('After paying, press **Check Payment**.');

  return panel({
    title: 'Complete Payment',
    body: [
      paymentQuote(payment, { amountDisplay, creditDisplay, gatewayLabel }),
      '',
      ...instructions,
    ].join('\n'),
    media: qrUrl
      ? [{ url: String(qrUrl), description: 'Payment QR code' }]
      : [],
    linkButtons: payUrl ? [{ label: 'Pay Now', url: String(payUrl) }] : [],
    buttons: [
      {
        id: `bill:paycheck:${id === undefined ? 'unknown' : id}`,
        label: 'Check Payment',
        style: 'primary',
      },
      backToWalletButton,
    ],
    footer: 'Do not pay twice for the same Payment ID. Credit: Its2Pawan',
  });
}

// ----------------------------------------------------------------- receipt

/**
 * Success receipt after a payment is credited.
 * @param {{payment: object, amountDisplay?: string,
 *          creditDisplay?: string, balanceDisplay?: string}} opts
 */
function buildPaymentReceiptPanel({
  payment = {},
  amountDisplay,
  creditDisplay,
  balanceDisplay,
} = {}) {
  const currency = firstOf(payment, ['currency', 'currencyCode']) || 'INR';
  const lines = [
    `**Amount paid** ${amountText(
      amountDisplay,
      firstOf(payment, ['amountMinor', 'amount_minor']),
      currency,
    )}`,
  ];
  if (creditDisplay || firstOf(payment, ['creditMinor', 'credit_minor']) !== undefined) {
    lines.push(
      `**Wallet credit** ${amountText(
        creditDisplay,
        firstOf(payment, ['creditMinor', 'credit_minor']),
        currency,
      )}`,
    );
  }
  if (balanceDisplay) lines.push(`**New balance** ${text(balanceDisplay)}`);
  const gateway = gatewayNameOf(payment);
  if (gateway) lines.push(`**Gateway** ${gateway}`);
  const id = paymentIdOf(payment);
  if (id !== undefined) lines.push(`**Payment ID** ${code(id)}`);
  const reference = firstOf(payment, [
    'providerPaymentId',
    'provider_payment_id',
    'reference',
    'orderId',
    'order_id',
  ]);
  if (reference) lines.push(`**Reference** ${code(reference)}`);
  lines.push(`**Status** ${code(statusOf(payment, 'paid'))}`);
  const paidAt = timeCode(
    firstOf(payment, ['paidAt', 'paid_at', 'completedAt', 'completed_at']),
  );
  if (paidAt) lines.push(`**Paid at** ${paidAt}`);

  return panel({
    title: 'Payment Successful',
    body: [
      '**Your wallet has been credited.**',
      '',
      quote(lines),
    ].join('\n'),
    buttons: [
      { id: 'bill:wallet', label: 'Wallet', style: 'primary' },
      { id: 'bill:shop', label: 'Shop', style: 'secondary' },
    ],
    footer: 'Keep this receipt for your records. Credit: Its2Pawan',
  });
}

// ------------------------------------------------------------------ status

/**
 * Plain pending / failed / expired status panel.
 * @param {{payment: object, status?: string, amountDisplay?: string}} opts
 */
function buildPaymentStatusPanel({ payment = {}, status, amountDisplay } = {}) {
  const state = statusOf(payment, status);
  const id = paymentIdOf(payment);

  const views = {
    pending: {
      title: 'Payment Pending',
      message:
        '**We have not received this payment yet.**\n' +
        'If you have already paid, wait a moment and check again.',
      buttons: [
        {
          id: `bill:paycheck:${id === undefined ? 'unknown' : id}`,
          label: 'Check Payment',
          style: 'primary',
        },
        walletButton,
      ],
    },
    failed: {
      title: 'Payment Failed',
      message:
        '**This payment did not go through.**\n' +
        'No amount was credited. You can try again with a new payment.',
      buttons: [
        { id: 'bill:topup', label: 'Try Again', style: 'primary' },
        walletButton,
      ],
    },
    expired: {
      title: 'Payment Expired',
      message:
        '**This payment link has expired.**\n' +
        'Create a new top-up to get a fresh payment link.',
      buttons: [
        { id: 'bill:topup', label: 'New Top-Up', style: 'primary' },
        walletButton,
      ],
    },
    cancelled: {
      title: 'Payment Cancelled',
      message: '**This payment was cancelled.**\nNo amount was credited.',
      buttons: [
        { id: 'bill:topup', label: 'New Top-Up', style: 'primary' },
        walletButton,
      ],
    },
  };

  const view =
    views[state] ||
    (['paid', 'success', 'successful', 'completed', 'credited'].includes(state)
      ? {
          title: 'Payment Successful',
          message: '**This payment is complete and credited.**',
          buttons: [
            { id: 'bill:wallet', label: 'Wallet', style: 'primary' },
            { id: 'bill:shop', label: 'Shop', style: 'secondary' },
          ],
        }
      : views.pending);

  const reason = firstOf(payment, ['failureReason', 'failure_reason', 'reason']);
  const detail = paymentQuote(payment, { amountDisplay, status: state });

  return panel({
    title: view.title,
    body: [
      view.message,
      '',
      detail,
      ...(reason ? ['', `**Reason** ${text(reason)}`] : []),
    ].join('\n'),
    buttons: view.buttons,
    footer: 'Credit: Its2Pawan',
  });
}

// ---------------------------------------------------------------- currency

function normalizeCurrencies(currencies) {
  return (Array.isArray(currencies) ? currencies : [])
    .filter((currency) => currency && (currency.code || currency.currency))
    .map((currency) => {
      const code3 = text(currency.code || currency.currency).toUpperCase();
      return {
        code: code3,
        symbol: text(currency.symbol, code3),
        name: text(currency.name, ''),
        rate: firstOf(currency, ['rate', 'rateToInr', 'rate_to_inr', 'value']),
        isDefault: Boolean(
          currency.isDefault || currency.default || code3 === 'INR',
        ),
        enabled: currency.enabled !== false && currency.active !== false,
      };
    });
}

function rateText(rate) {
  if (rate === null || rate === undefined || rate === '') return '—';
  const n = Number(rate);
  return Number.isFinite(n) ? String(n) : text(rate);
}

/**
 * Pick the wallet/display currency. INR is marked as default;
 * the current currency is pre-selected in the menu.
 * @param {{currencies: Array<{code: string, symbol?: string, rate?: number,
 *          isDefault?: boolean, enabled?: boolean}>,
 *          currentCode?: string, selectId?: string}} opts
 *        selectId defaults to 'bill:currency'.
 */
function buildCurrencyPanel({
  currencies,
  currentCode,
  selectId = 'bill:currency',
} = {}) {
  let list = normalizeCurrencies(currencies).filter((c) => c.enabled);
  if (list.length === 0) {
    list = [
      { code: 'INR', symbol: '₹', name: '', rate: 1, isDefault: true, enabled: true },
    ];
  }
  const current = text(currentCode, 'INR').toUpperCase();

  const lines = list.map((currency) => {
    const marks = [];
    if (currency.isDefault) marks.push('**Default**');
    if (currency.code === current) marks.push('**Current**');
    return [
      code(currency.code),
      `**${currency.symbol}**`,
      `rate ${code(rateText(currency.rate))}`,
      ...marks,
    ].join(' — ');
  });

  return panel({
    title: 'Currency',
    body: [
      quote([
        `**Current currency** ${code(current)}`,
        '**Default currency** `INR`',
      ]),
      '',
      ...lines,
      '',
      'Choose a currency below. Wallet credit is always stored safely; only the display and checkout currency changes.',
    ].join('\n'),
    selects: [
      {
        id: selectId || 'bill:currency',
        placeholder: 'Choose currency',
        options: list.map((currency) => ({
          label:
            `${currency.code} ${currency.symbol}` +
            (currency.code === current ? ' (current)' : ''),
          value: currency.code,
          description: [
            currency.name || null,
            `Rate ${rateText(currency.rate)}`,
            currency.isDefault ? 'Default' : null,
          ]
            .filter(Boolean)
            .join(' — '),
          default: currency.code === current,
        })),
      },
    ],
    buttons: [backToWalletButton],
    footer: 'INR is the default currency. Credit: Its2Pawan',
  });
}

// ------------------------------------------------------------------- admin

/**
 * Gateway configuration status for admins. Key values are never
 * rendered — only key names with a masked placeholder. Any secret
 * fields present on the input objects are ignored (whitelist).
 * @param {{statuses: Array<object>|Object<string, object>}} opts
 *        Each status: { id, label, configured, currencies,
 *        webhookPath, keys/keyNames/maskedKeys }.
 */
function buildGatewayAdminPanel({ statuses } = {}) {
  const list = Array.isArray(statuses)
    ? statuses
    : statuses && typeof statuses === 'object'
      ? Object.entries(statuses).map(([id, value]) => ({
          id,
          ...(value && typeof value === 'object' ? value : {}),
        }))
      : [];

  const blocks = list
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const label = text(entry.label || entry.name || entry.id, 'Gateway');
      const configured = Boolean(
        entry.configured ?? entry.enabled ?? entry.ready ?? entry.active,
      );
      const lines = [
        `**${label}** — ${code(configured ? 'configured' : 'not configured')}`,
      ];

      const currencies = Array.isArray(entry.currencies)
        ? entry.currencies.map((c) => text(c && c.code ? c.code : c)).filter(Boolean)
        : entry.currency
          ? [text(entry.currency)]
          : [];
      if (currencies.length) {
        lines.push(`> **Currencies** ${code(currencies.join(', '))}`);
      }

      const webhook = firstOf(entry, ['webhookPath', 'webhook_path', 'webhook']);
      if (webhook) lines.push(`> **Webhook** ${code(webhook)}`);

      // Key names only, always masked. A caller-supplied masked
      // value is kept only if it is already masked (• or *).
      const rawKeys =
        entry.keys || entry.keyNames || entry.maskedKeys || entry.envKeys || [];
      const keyLines = (Array.isArray(rawKeys) ? rawKeys : [rawKeys])
        .map((key) => {
          if (typeof key === 'string') return `${code(key)} \`••••••••\``;
          if (key && typeof key === 'object') {
            const name = text(key.name || key.key || key.env, '');
            if (!name) return null;
            const masked = text(key.masked || key.value, '');
            const shown = /[•*]/.test(masked) ? masked : '••••••••';
            return `${code(name)} \`${shown}\``;
          }
          return null;
        })
        .filter(Boolean);
      if (keyLines.length) lines.push(`> **Keys** ${keyLines.join(', ')}`);

      return lines.join('\n');
    });

  return panel({
    title: 'Payment Gateways',
    body: blocks.length
      ? blocks.join('\n\n')
      : '**No payment gateway is configured yet.**',
    buttons: [
      { id: 'bill:admindashboard', label: 'Back', style: 'secondary' },
    ],
    footer: 'Key values are never shown here. Credit: Its2Pawan',
  });
}

/**
 * Currency table for admins: code / symbol / rate / default / enabled.
 * @param {{currencies: Array<object>}} opts
 */
function buildCurrencyAdminPanel({ currencies } = {}) {
  const list = normalizeCurrencies(currencies);

  const lines = list.map((currency) =>
    [
      code(currency.code),
      `**${currency.symbol}**`,
      `rate ${code(rateText(currency.rate))}`,
      currency.isDefault ? code('default') : code('—'),
      code(currency.enabled ? 'enabled' : 'disabled'),
    ].join(' — '),
  );

  return panel({
    title: 'Currencies',
    body: list.length
      ? [
          '**Code** — **Symbol** — **Rate** — **Default** — **Status**',
          '',
          ...lines,
        ].join('\n')
      : '**No currencies configured.** `INR` is used as the default.',
    buttons: [
      { id: 'bill:admindashboard', label: 'Back', style: 'secondary' },
    ],
    footer: 'INR is the default currency. Credit: Its2Pawan',
  });
}

module.exports = {
  buildGatewaySelectPanel,
  buildPaymentPanel,
  buildPaymentReceiptPanel,
  buildPaymentStatusPanel,
  buildCurrencyPanel,
  buildGatewayAdminPanel,
  buildCurrencyAdminPanel,
};
