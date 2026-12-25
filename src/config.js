'use strict';

/**
 * Central configuration, loaded from environment variables.
 *
 * Requiring this module never throws: `config` is populated best-effort
 * from the current environment. Call `loadConfig()` at startup to
 * re-read the environment and fail fast with a clear error when a
 * required variable is missing.
 *
 * Environment variables:
 *   DISCORD_TOKEN          (required) Discord bot token
 *   CLIENT_ID              (required) Discord application/client ID
 *   GUILD_ID               (optional) Guild ID for guild-scoped slash commands
 *   PREFIX                 (optional) Prefix for prefix commands, default '+'
 *   PTERO_PANEL_URL        (required) Pterodactyl panel base URL
 *   PTERO_APPLICATION_KEY  (required) Pterodactyl Application API key (ptla_...)
 *   PTERO_CLIENT_KEY       (required) Pterodactyl Client API key (ptlc_...)
 *   OWNER_IDS              (optional) Comma-separated Discord user IDs
 *   ADMIN_ROLE_IDS         (optional) Comma-separated Discord role IDs
 *
 * Billing (all optional):
 *   DB_PATH                SQLite billing DB path, default ./data/billing.db
 *   CURRENCY               Wallet/plan currency code, default INR
 *   UPI_ID                 UPI ID shown for manual top-ups
 *   LOG_CHANNEL_ID         Channel for billing/order logs
 *   ADMIN_CHANNEL_ID       Channel for top-up approval requests
 *   EMAIL_VERIFICATION     auto | required | off, default auto
 *                          (auto = email OTP when SMTP is configured,
 *                          otherwise Discord DM verification)
 *   SUSPEND_ON_EXPIRY      Suspend servers when a service expires,
 *                          default true
 *   SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS /
 *   SMTP_FROM              SMTP settings for verification emails
 *   DEFAULT_CURRENCY       Default currency, default INR (₹)
 *   WEBHOOK_PORT           Optional payment webhook HTTP port
 *   PAYMENT_RETURN_URL     Return URL after gateway payment
 *   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAY_WEBHOOK_SECRET
 *   STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET /
 *   STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL
 *   ADYEN_API_KEY / ADYEN_MERCHANT_ACCOUNT / ADYEN_ENV /
 *   ADYEN_HMAC_KEY / ADYEN_RETURN_URL
 *   FAMGATEWAY_API_KEY / FAMGATEWAY_WEBHOOK_SECRET
 */

const REQUIRED_ENV_VARS = [
  'DISCORD_TOKEN',
  'CLIENT_ID',
  'PTERO_PANEL_URL',
  'PTERO_APPLICATION_KEY',
  'PTERO_CLIENT_KEY',
];

/** Parse a comma-separated env value into a clean list of strings. */
function parseIdList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Trim whitespace and remove any trailing slashes from a URL. */
function normalizePanelUrl(value) {
  if (!value) return '';
  return String(value).trim().replace(/\/+$/, '');
}

/** Parse a boolean env value; `fallback` when unset/unrecognised. */
function parseBool(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/**
 * The live config object. `loadConfig()` mutates this same object so
 * modules that destructured `config` at require time always see the
 * latest values.
 */
const config = {
  token: '',
  clientId: '',
  guildId: null,
  prefix: '+',
  panelUrl: '',
  appKey: '',
  clientKey: '',
  ownerIds: [],
  adminRoleIds: [],

  // Billing
  dbPath: './data/billing.db',
  currency: 'INR',
  upiId: null,
  logChannelId: null,
  adminChannelId: null,
  emailVerification: 'auto',
  suspendOnExpiry: true,
  webhookPort: null,
  paymentReturnUrl: null,
  gateways: {
    razorpay: { keyId: '', keySecret: '', webhookSecret: '' },
    stripe: { secretKey: '', webhookSecret: '', successUrl: '', cancelUrl: '' },
    adyen: { apiKey: '', merchantAccount: '', env: 'test', hmacKey: '', returnUrl: '' },
    famgateway: { apiKey: '', webhookSecret: '' },
  },
  smtp: {
    host: '',
    port: 587,
    secure: false,
    user: '',
    pass: '',
    from: '',
  },
};

/** Read the environment into `config` without validating anything. */
function readEnv() {
  const env = process.env;

  config.token = (env.DISCORD_TOKEN || '').trim();
  config.clientId = (env.CLIENT_ID || '').trim();
  config.guildId = (env.GUILD_ID || '').trim() || null;
  config.prefix = (env.PREFIX || '').trim() || '+';
  config.panelUrl = normalizePanelUrl(env.PTERO_PANEL_URL);
  config.appKey = (env.PTERO_APPLICATION_KEY || '').trim();
  config.clientKey = (env.PTERO_CLIENT_KEY || '').trim();
  config.ownerIds = parseIdList(env.OWNER_IDS);
  config.adminRoleIds = parseIdList(env.ADMIN_ROLE_IDS);

  // Billing
  config.dbPath = (env.DB_PATH || '').trim() || './data/billing.db';
  config.currency =
    (env.DEFAULT_CURRENCY || env.CURRENCY || '').trim().toUpperCase() || 'INR';
  config.upiId = (env.UPI_ID || '').trim() || null;
  config.logChannelId = (env.LOG_CHANNEL_ID || '').trim() || null;
  config.adminChannelId = (env.ADMIN_CHANNEL_ID || '').trim() || null;

  const emailVerification = (env.EMAIL_VERIFICATION || '')
    .trim()
    .toLowerCase();
  config.emailVerification = ['auto', 'required', 'off'].includes(
    emailVerification,
  )
    ? emailVerification
    : 'auto';

  config.suspendOnExpiry = parseBool(env.SUSPEND_ON_EXPIRY, true);

  const webhookPort = Number.parseInt(env.WEBHOOK_PORT, 10);
  config.webhookPort =
    Number.isFinite(webhookPort) && webhookPort > 0 ? webhookPort : null;
  config.paymentReturnUrl = (env.PAYMENT_RETURN_URL || '').trim() || null;
  config.gateways = {
    razorpay: {
      keyId: (env.RAZORPAY_KEY_ID || '').trim(),
      keySecret: env.RAZORPAY_KEY_SECRET || '',
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
    },
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY || '',
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
      successUrl: (env.STRIPE_SUCCESS_URL || '').trim(),
      cancelUrl: (env.STRIPE_CANCEL_URL || '').trim(),
    },
    adyen: {
      apiKey: env.ADYEN_API_KEY || '',
      merchantAccount: (env.ADYEN_MERCHANT_ACCOUNT || '').trim(),
      env: (env.ADYEN_ENV || 'test').trim().toLowerCase() === 'live' ? 'live' : 'test',
      hmacKey: env.ADYEN_HMAC_KEY || '',
      returnUrl: (env.ADYEN_RETURN_URL || '').trim(),
    },
    famgateway: {
      apiKey: env.FAMGATEWAY_API_KEY || '',
      webhookSecret: env.FAMGATEWAY_WEBHOOK_SECRET || '',
    },
  };

  const smtpPort = Number.parseInt(env.SMTP_PORT, 10);
  config.smtp = {
    host: (env.SMTP_HOST || '').trim(),
    port: Number.isFinite(smtpPort) && smtpPort > 0 ? smtpPort : 587,
    // Port 465 is implicit TLS; default secure on for it unless the
    // operator explicitly set SMTP_SECURE.
    secure: parseBool(
      env.SMTP_SECURE,
      Number.isFinite(smtpPort) && smtpPort === 465,
    ),
    user: (env.SMTP_USER || '').trim(),
    pass: env.SMTP_PASS || '',
    from: (env.SMTP_FROM || '').trim(),
  };

  return config;
}

/**
 * Load and validate configuration from the environment.
 *
 * @returns {typeof config} The populated config object.
 * @throws {Error} Listing every missing required environment variable.
 */
function loadConfig() {
  const missing = REQUIRED_ENV_VARS.filter(
    (name) => !(process.env[name] || '').trim(),
  );

  if (missing.length > 0) {
    throw new Error(
      'Missing required environment variable(s):\n' +
        missing.map((name) => `  - ${name}`).join('\n') +
        '\nSet them in your environment (or .env file) and restart the bot.',
    );
  }

  return readEnv();
}

// Best-effort population on require; validation happens in loadConfig().
readEnv();

module.exports = { loadConfig, config };
