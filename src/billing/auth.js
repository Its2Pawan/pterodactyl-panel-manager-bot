'use strict';

/**
 * Billing auth core — registration, OTP verification, account guards.
 *
 * Flow: registerAccount() creates the Pterodactyl panel user + local
 * billing user + wallet, then issueOtp() sends a 6-digit code over
 * Discord DM (always attempted) and email (when SMTP is configured and
 * email verification is not 'off'). verifyOtp() checks the latest DM
 * or email code (10-minute expiry, max 5 attempts) and flips the
 * dmVerified / emailVerified flags.
 *
 * Depends on sibling modules (same folder):
 *   ./store    — persistence (rows are camelCase)
 *   ./security — hashPassword / verifyPassword / generateOtp /
 *                hashOtp(code, userId) / verifyOtpHash(code, userId, hash)
 *   ./mailer   — isSmtpConfigured(config) / sendOtpEmail(config, {...})
 * They are required lazily (and ctx.store wins when present) so merely
 * loading this module never crashes the bot before they exist.
 *
 * Passwords are only ever passed to Pterodactyl (to create the panel
 * account) and to hashPassword() — never logged, never stored plain.
 *
 * Credit: Its2Pawan
 */

const {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { panel } = require('../components/ui');

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OTP_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ------------------------------------------------------------------ deps

function loadDep(ctx, name) {
  if (ctx && ctx[name]) return ctx[name];
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(`./${name}`);
  } catch {
    return null;
  }
}

const getStore = (ctx) => loadDep(ctx, 'store');
const getSecurity = (ctx) => loadDep(ctx, 'security');
const getMailer = (ctx) => loadDep(ctx, 'mailer');

function cfg(ctx) {
  return (ctx && ctx.config) || {};
}

function prefixOf(ctx) {
  return cfg(ctx).prefix || process.env.PREFIX || '+';
}

function currencyOf(ctx) {
  return cfg(ctx).currency || '₹';
}

function formatMoney(ctx, amount) {
  const value = Number(amount) || 0;
  return `${currencyOf(ctx)} ${value.toFixed(2)}`;
}

/**
 * Wallet balance display. Store rows carry integer minor units
 * (`balanceMinor`, paise/cents); prefer billing/format.js when present.
 */
function walletBalanceText(ctx, wallet) {
  if (!wallet) return formatMoney(ctx, 0);
  const minor = field(wallet, 'balanceMinor', 'balance_minor');
  if (minor !== undefined && minor !== null) {
    const format = loadDep(null, 'format');
    const currency =
      wallet.currency ||
      (/^[A-Za-z]{3}$/.test(String(cfg(ctx).currency || ''))
        ? cfg(ctx).currency
        : 'INR');
    if (format && typeof format.formatMoney === 'function') {
      try {
        return format.formatMoney(minor, currency);
      } catch {
        // Fall through to local formatting.
      }
    }
    return formatMoney(ctx, (Number(minor) || 0) / 100);
  }
  return formatMoney(ctx, field(wallet, 'balance', 'balance'));
}

// ------------------------------------------------------- row field access
// Rows are camelCase per the store contract; snake_case fallbacks keep
// this working if a column name ever leaks through unmapped.

function field(row, camel, snake) {
  if (!row) return undefined;
  return row[camel] !== undefined ? row[camel] : row[snake];
}

const isDmVerified = (user) => Boolean(field(user, 'dmVerified', 'dm_verified'));
const isEmailVerified = (user) =>
  Boolean(field(user, 'emailVerified', 'email_verified'));
const isSuspended = (user) =>
  Boolean(field(user, 'suspended', 'suspended')) ||
  String(field(user, 'status', 'status') || '').toLowerCase() === 'suspended';

function toTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value).replace(' ', 'T'));
  return Number.isNaN(parsed) ? null : parsed;
}

// ------------------------------------------------------------ verification

/**
 * What verification this deployment requires.
 * DM is always required. Email is required when emailVerification is
 * 'required', or 'auto' with SMTP configured. 'off' never requires it.
 *
 * @returns {{dm: true, email: boolean}}
 */
function verificationRequirement(config) {
  const mode = String((config && config.emailVerification) || 'auto').toLowerCase();
  let email = false;
  if (mode === 'required') email = true;
  else if (mode === 'auto') {
    const mailer = getMailer(null);
    try {
      email = Boolean(mailer && mailer.isSmtpConfigured(config || {}));
    } catch {
      email = false;
    }
  }
  return { dm: true, email };
}

function isFullyVerified(user, config) {
  if (!user) return false;
  const req = verificationRequirement(config);
  if (req.dm && !isDmVerified(user)) return false;
  if (req.email && !isEmailVerified(user)) return false;
  return true;
}

// ------------------------------------------------------------------ panels

function registerPanel(ctx) {
  const prefix = prefixOf(ctx);
  return panel({
    title: 'Create Your Account',
    body:
      'Register once to get your panel account, wallet and services.\n\n' +
      'You will choose a **username**, **email** and **password** for the ' +
      'panel, then verify with a one-time code sent to your Discord DM' +
      (verificationRequirement(cfg(ctx)).email ? ' and email' : '') +
      '.\n\n' +
      `-# Your password is stored only as a secure hash. ` +
      `Make sure your DMs are open so the code can reach you. ` +
      `Prefix: \`${prefix}register\``,
    buttons: [{ id: 'bill:register', label: 'Register', style: 'primary' }],
    footer: 'Already registered? Use the account command to see your status.',
  });
}

function verifyPanel(ctx, user, note) {
  const req = verificationRequirement(cfg(ctx));
  const lines = [];
  if (note) lines.push(note, '');
  lines.push(
    'Enter the 6-digit code we sent you to finish verifying your account.',
    '',
    `**Discord DM** — ${isDmVerified(user) ? '✅ Verified' : '❌ Pending'}`,
  );
  if (req.email) {
    lines.push(
      `**Email** — ${isEmailVerified(user) ? '✅ Verified' : '❌ Pending'}`,
    );
  }
  lines.push(
    '',
    '-# Codes expire in 10 minutes. Did not get one? Open your DMs, then resend.',
  );
  return panel({
    title: 'Verify Your Account',
    body: lines.join('\n'),
    buttons: [
      { id: 'bill:verify', label: 'Enter Code', style: 'primary' },
      { id: 'bill:resend', label: 'Resend Code', style: 'secondary' },
    ],
  });
}

function dmClosedPanel(ctx, user) {
  return panel({
    title: 'We Could Not DM You',
    body:
      'Your verification code could not be delivered because your Discord ' +
      'DMs are closed for this server.\n\n' +
      '**Fix:** Server Settings → Privacy Settings → turn on ' +
      '**Direct Messages**, then tap **Resend Code** below.',
    buttons: [
      { id: 'bill:resend', label: 'Resend Code', style: 'primary' },
      { id: 'bill:verify', label: 'Enter Code', style: 'secondary' },
    ],
    footer: user ? `Account: ${user.username}` : undefined,
  });
}

function suspendedPanel() {
  return panel({
    title: 'Account Suspended',
    body:
      'Your account is suspended, so billing actions are blocked.\n\n' +
      'Please contact an admin if you think this is a mistake.',
  });
}

function accountPanel(ctx, user, wallet) {
  const req = verificationRequirement(cfg(ctx));
  const verified = isFullyVerified(user, cfg(ctx));
  const fields = [
    { name: 'Username', value: `\`${user.username}\`` },
    { name: 'Email', value: user.email || '—' },
    {
      name: 'Panel Account',
      value:
        (field(user, 'pteroUserId', 'ptero_user_id')
          ? `ID \`${field(user, 'pteroUserId', 'ptero_user_id')}\``
          : 'Not linked') +
        (cfg(ctx).panelUrl ? `\n${cfg(ctx).panelUrl}` : ''),
    },
    {
      name: 'Verification',
      value:
        `Discord DM — ${isDmVerified(user) ? '✅ Verified' : '❌ Pending'}` +
        (req.email
          ? `\nEmail — ${isEmailVerified(user) ? '✅ Verified' : '❌ Pending'}`
          : '\nEmail — not required'),
    },
    { name: 'Wallet Balance', value: `**${walletBalanceText(ctx, wallet)}**` },
    {
      name: 'Status',
      value: isSuspended(user)
        ? '⛔ Suspended'
        : verified
          ? '✅ Active'
          : '⏳ Verification pending',
    },
  ];
  const buttons = verified
    ? [
        { id: 'bill:shop', label: 'Shop', style: 'primary' },
        { id: 'bill:wallet', label: 'Wallet', style: 'secondary' },
        { id: 'bill:services', label: 'My Services', style: 'secondary' },
      ]
    : [
        { id: 'bill:verify', label: 'Enter Code', style: 'primary' },
        { id: 'bill:resend', label: 'Resend Code', style: 'secondary' },
        { id: 'bill:wallet', label: 'Wallet', style: 'secondary' },
      ];
  return panel({
    title: 'My Account',
    body: verified
      ? 'Your account is verified and ready to use.'
      : 'Finish verification to unlock the shop and services.',
    fields,
    buttons,
    footer: 'Its2Pawan',
  });
}

// ------------------------------------------------------------------ modals

function modalField(id, label, { placeholder, required = true, maxLength } = {}) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(TextInputStyle.Short)
    .setRequired(required);
  if (placeholder) input.setPlaceholder(placeholder);
  if (maxLength) input.setMaxLength(maxLength);
  return new ActionRowBuilder().addComponents(input);
}

/** Register modal — customId `bill:registerModal`. */
function buildRegisterModal() {
  return new ModalBuilder()
    .setCustomId('bill:registerModal')
    .setTitle('Create Your Account')
    .addComponents(
      modalField('username', 'Panel username', {
        placeholder: 'e.g. pawan_07 (3-32 chars)',
        maxLength: 32,
      }),
      modalField('email', 'Email address', {
        placeholder: 'you@example.com',
        maxLength: 254,
      }),
      modalField('password', 'Panel password (min 8 chars)', {
        placeholder: 'Choose a strong password',
        maxLength: 128,
      }),
    );
}

/** Verify modal — customId `bill:verifyModal`. */
function buildVerifyModal() {
  return new ModalBuilder()
    .setCustomId('bill:verifyModal')
    .setTitle('Verify Your Account')
    .addComponents(
      modalField('code', '6-digit verification code', {
        placeholder: '123456',
        maxLength: 10,
      }),
    );
}

// ------------------------------------------------------------------- audit

/** Best-effort audit line to LOG_CHANNEL_ID. Never throws. */
async function auditLog(ctx, text) {
  try {
    const channelId =
      cfg(ctx).logChannelId || process.env.LOG_CHANNEL_ID || null;
    const client = ctx && ctx.client;
    if (!channelId || !client || !client.channels) return false;
    let channel =
      client.channels.cache && client.channels.cache.get(String(channelId));
    if (!channel && typeof client.channels.fetch === 'function') {
      channel = await client.channels.fetch(String(channelId));
    }
    if (!channel || typeof channel.send !== 'function') return false;
    await channel.send(
      panel({ title: 'Billing Log', body: String(text), footer: 'Its2Pawan' }),
    );
    return true;
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------- OTP

async function resolveDiscordUser(ctx, user) {
  if (ctx && ctx.user && typeof ctx.user.send === 'function') {
    if (!user || String(ctx.user.id) === String(field(user, 'discordId', 'discord_id'))) {
      return ctx.user;
    }
  }
  const discordId = field(user, 'discordId', 'discord_id');
  const client = ctx && ctx.client;
  if (discordId && client && client.users) {
    if (client.users.cache && client.users.cache.get(String(discordId))) {
      return client.users.cache.get(String(discordId));
    }
    if (typeof client.users.fetch === 'function') {
      return client.users.fetch(String(discordId));
    }
  }
  return (ctx && ctx.user) || null;
}

/**
 * Issue fresh OTPs: DM always attempted; email too when SMTP is
 * configured and emailVerification !== 'off'. Each channel gets its
 * own code, stored only as a hash, expiring in 10 minutes. Previous
 * codes for a channel are invalidated first.
 *
 * @returns {Promise<{dmSent: boolean, emailSent: boolean, errors: string[]}>}
 */
async function issueOtp(ctx, user) {
  const result = { dmSent: false, emailSent: false, errors: [] };
  const store = getStore(ctx);
  const security = getSecurity(ctx);
  const mailer = getMailer(ctx);
  if (!store || !security) {
    result.errors.push('Billing storage is not available yet.');
    return result;
  }

  const config = cfg(ctx);
  const mode = String(config.emailVerification || 'auto').toLowerCase();
  const smtpReady = (() => {
    try {
      return Boolean(mailer && mailer.isSmtpConfigured(config));
    } catch {
      return false;
    }
  })();
  const wantEmail = mode !== 'off' && smtpReady;
  if (mode === 'required' && !smtpReady) {
    result.errors.push(
      'Email verification is required but SMTP is not configured — contact an admin.',
    );
  }

  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();

  // --- Discord DM (always) ---
  try {
    const code = String(security.generateOtp());
    await store.invalidateOtps(user.id, 'dm');
    await store.createOtp(
      user.id,
      'dm',
      security.hashOtp(code, user.id),
      expiresAt,
    );
    const discordUser = await resolveDiscordUser(ctx, user);
    if (!discordUser || typeof discordUser.send !== 'function') {
      throw new Error('Discord user not reachable');
    }
    await discordUser.send(
      panel({
        title: 'Your Verification Code',
        body:
          `Hi **${user.username}**, your verification code is:\n\n` +
          `# \`${code}\`\n\n` +
          'Enter it with the **Enter Code** button (or the verify command). ' +
          'It expires in **10 minutes**.\n\n' +
          '-# Never share this code with anyone. Staff will never ask for it.',
        footer: 'Its2Pawan',
      }),
    );
    result.dmSent = true;
  } catch (err) {
    result.errors.push(
      `DM failed (DMs may be closed): ${err && err.message ? err.message : err}`,
    );
  }

  // --- Email (when configured / required) ---
  if (wantEmail) {
    try {
      const code = String(security.generateOtp());
      await store.invalidateOtps(user.id, 'email');
      await store.createOtp(
        user.id,
        'email',
        security.hashOtp(code, user.id),
        expiresAt,
      );
      await mailer.sendOtpEmail(config, {
        to: user.email,
        username: user.username,
        code,
      });
      result.emailSent = true;
    } catch (err) {
      result.errors.push(
        `Email failed: ${err && err.message ? err.message : err}`,
      );
    }
  }

  return result;
}

/**
 * Resend OTPs with a 60-second cooldown measured from the most recent
 * OTP row (either channel).
 *
 * @returns {Promise<{ok: boolean, retryAfterSec?: number,
 *   dmSent?: boolean, emailSent?: boolean, errors?: string[]}>}
 */
async function resendOtp(ctx, user) {
  const store = getStore(ctx);
  if (!store) return { ok: false, errors: ['Billing storage is not available yet.'] };

  let latest = null;
  for (const channel of ['dm', 'email']) {
    try {
      const row = await store.getLatestOtp(user.id, channel);
      const created = row && toTime(field(row, 'createdAt', 'created_at'));
      if (created && (!latest || created > latest)) latest = created;
    } catch {
      // No row / lookup failure — treat as no cooldown.
    }
  }
  if (latest) {
    const elapsed = Date.now() - latest;
    if (elapsed < RESEND_COOLDOWN_MS) {
      return {
        ok: false,
        retryAfterSec: Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000),
      };
    }
  }

  const sent = await issueOtp(ctx, user);
  return { ok: sent.dmSent || sent.emailSent, ...sent };
}

/**
 * Verify a code against the latest DM and email OTPs.
 * Max 5 attempts per code; expired codes are rejected. On success the
 * matching channel flag (dmVerified / emailVerified) is set and the
 * code is consumed.
 *
 * @returns {Promise<{ok: boolean, channel?: string, user?: object,
 *   fullyVerified?: boolean, alreadyVerified?: boolean, error?: string}>}
 */
async function verifyOtp(ctx, user, code) {
  const store = getStore(ctx);
  const security = getSecurity(ctx);
  if (!store || !security) {
    return { ok: false, error: 'Billing storage is not available yet.' };
  }
  if (isSuspended(user)) return { ok: false, error: 'Your account is suspended.' };

  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{4,10}$/.test(clean)) {
    return { ok: false, error: 'Enter the numeric code we sent you.' };
  }
  if (isFullyVerified(user, cfg(ctx))) {
    return { ok: true, user, fullyVerified: true, alreadyVerified: true };
  }

  let sawLiveCode = false;
  let lockedOut = false;

  for (const channel of ['dm', 'email']) {
    let row = null;
    try {
      row = await store.getLatestOtp(user.id, channel);
    } catch {
      row = null;
    }
    if (!row || row.consumed || field(row, 'consumedAt', 'consumed_at')) continue;

    const expires = toTime(field(row, 'expiresAt', 'expires_at'));
    if (expires && expires <= Date.now()) continue; // expired

    const attempts = Number(field(row, 'attempts', 'attempts')) || 0;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      lockedOut = true;
      continue;
    }
    sawLiveCode = true;

    const hash = field(row, 'codeHash', 'code_hash');
    let match = false;
    try {
      match = Boolean(security.verifyOtpHash(clean, user.id, hash));
    } catch {
      match = false;
    }

    if (match) {
      await store.consumeOtp(row.id);
      const patch =
        channel === 'dm' ? { dmVerified: true } : { emailVerified: true };
      const updated = (await store.updateUser(user.id, patch)) || {
        ...user,
        ...patch,
      };
      const fullyVerified = isFullyVerified(updated, cfg(ctx));
      await auditLog(
        ctx,
        `✅ **${updated.username}** verified via ${channel === 'dm' ? 'Discord DM' : 'email'}` +
          (fullyVerified ? ' — account fully verified.' : ' — one step remaining.'),
      );
      return { ok: true, channel, user: updated, fullyVerified };
    }

    await store.incrementOtpAttempts(row.id);
  }

  if (lockedOut && !sawLiveCode) {
    return {
      ok: false,
      error: 'Too many wrong attempts. Resend a new code and try again.',
    };
  }
  if (!sawLiveCode) {
    return {
      ok: false,
      error: 'No active code found — it may have expired. Resend a new code.',
    };
  }
  return { ok: false, error: 'That code does not match. Check it and try again.' };
}

// -------------------------------------------------------------- registration

function validateRegistration({ username, email, password }) {
  if (!USERNAME_RE.test(String(username || ''))) {
    return 'Username must be 3-32 characters: letters, numbers, `_`, `.` or `-`.';
  }
  if (!EMAIL_RE.test(String(email || ''))) {
    return 'Enter a valid email address.';
  }
  if (!password || String(password).length < 8) {
    return 'Password must be at least 8 characters.';
  }
  if (String(password).length > 128) {
    return 'Password must be at most 128 characters.';
  }
  return null;
}

/** Exact-match duplicate check against the Pterodactyl panel. */
async function pteroDuplicate(ctx, username, email) {
  const ptero = ctx && ctx.ptero;
  if (!ptero || typeof ptero.listUsers !== 'function') return null;
  const checks = [
    ['username', username],
    ['email', email],
  ];
  for (const [kind, value] of checks) {
    try {
      const res = await ptero.listUsers(1, 50, value);
      const rows = (res && res.data) || [];
      const hit = rows.some((row) => {
        const attrs = (row && row.attributes) || row || {};
        return (
          String(attrs[kind] || '').toLowerCase() ===
          String(value).toLowerCase()
        );
      });
      if (hit) return kind;
    } catch {
      // Panel lookup failed — creation below will surface a real clash.
    }
  }
  return null;
}

/**
 * Register a billing + panel account and issue verification OTPs.
 * Never creates a duplicate: an existing Discord account short-circuits.
 *
 * @returns {Promise<{ok: boolean, user?: object, wallet?: object,
 *   otp?: {dmSent: boolean, emailSent: boolean, errors: string[]},
 *   existing?: boolean, error?: string}>}
 */
async function registerAccount(ctx, { username, email, password } = {}) {
  const store = getStore(ctx);
  const security = getSecurity(ctx);
  if (!store || !security) {
    return { ok: false, error: 'Billing storage is not available yet.' };
  }

  const cleanUsername = String(username || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const invalid = validateRegistration({
    username: cleanUsername,
    email: cleanEmail,
    password,
  });
  if (invalid) return { ok: false, error: invalid };

  const discordId = String(
    (ctx.user && ctx.user.id) ||
      (ctx.member && ctx.member.id) ||
      ctx.userId ||
      '',
  );
  if (!discordId) return { ok: false, error: 'Could not identify your Discord account.' };

  // Local duplicates: Discord / email / username.
  const byDiscord = await store.getUserByDiscord(discordId);
  if (byDiscord) {
    return {
      ok: false,
      existing: true,
      user: byDiscord,
      error: 'You already have an account.',
    };
  }
  if (await store.getUserByEmail(cleanEmail)) {
    return { ok: false, error: 'That email is already registered.' };
  }
  if (await store.getUserByUsername(cleanUsername)) {
    return { ok: false, error: 'That username is already taken.' };
  }

  // Panel duplicates.
  const dupKind = await pteroDuplicate(ctx, cleanUsername, cleanEmail);
  if (dupKind) {
    return {
      ok: false,
      error:
        dupKind === 'email'
          ? 'That email already has a panel account.'
          : 'That username already exists on the panel.',
    };
  }

  // Create the Pterodactyl user first so a panel failure leaves no
  // half-registered local row behind.
  let pteroUserId = null;
  if (ctx.ptero && typeof ctx.ptero.createUser === 'function') {
    try {
      const created = await ctx.ptero.createUser({
        email: cleanEmail,
        username: cleanUsername,
        first_name: cleanUsername,
        last_name: 'User',
        password: String(password),
      });
      const attrs = (created && created.attributes) || created || {};
      pteroUserId = attrs.id !== undefined ? attrs.id : null;
    } catch (err) {
      const detail =
        err && err.message ? String(err.message).slice(0, 300) : 'unknown error';
      return {
        ok: false,
        error: `Panel account could not be created: ${detail}`,
      };
    }
  }

  let user;
  try {
    const passwordHash = await security.hashPassword(String(password));
    user = await store.createUser({
      discordId,
      username: cleanUsername,
      email: cleanEmail,
      passwordHash,
      pteroUserId,
    });
  } catch (err) {
    // Roll back the panel user if we can, so retrying stays clean.
    if (pteroUserId && ctx.ptero && typeof ctx.ptero.deleteUser === 'function') {
      try {
        await ctx.ptero.deleteUser(pteroUserId);
      } catch {
        // Best effort only.
      }
    }
    return {
      ok: false,
      error: 'Account could not be saved. Please try again or contact an admin.',
    };
  }

  let wallet = null;
  try {
    const code = /^[A-Za-z]{3}$/.test(String(cfg(ctx).currency || ''))
        ? cfg(ctx).currency
        : undefined;
      wallet =
        (await store.ensureWallet(user.id, code)) ||
        (await store.getWallet(user.id));
  } catch {
    wallet = null;
  }

  const otp = await issueOtp(ctx, user);
  await auditLog(
    ctx,
    `🆕 New registration: **${user.username}** (${user.email})` +
      (pteroUserId ? ` — panel user #${pteroUserId}` : '') +
      ` — DM OTP ${otp.dmSent ? 'sent' : 'FAILED'}` +
      (otp.emailSent ? ', email OTP sent' : '') +
      '.',
  );

  return { ok: true, user, wallet, otp };
}

// ------------------------------------------------------------------- guard

/**
 * Guard for billing actions: replies with the right panel and returns
 * null when the caller has no account, is suspended, or has not
 * finished verification. Returns the user row when fully verified.
 */
async function requireVerified(ctx) {
  const store = getStore(ctx);
  const reply = async (payload) => {
    if (ctx && typeof ctx.reply === 'function') {
      try {
        await ctx.reply(payload);
      } catch {
        // Denial panel could not be sent; still deny.
      }
    }
  };

  if (!store) {
    await reply(
      panel({
        title: 'Billing Unavailable',
        body: 'Billing storage is not available yet. Please try again later.',
      }),
    );
    return null;
  }

  const discordId = String(
    (ctx.user && ctx.user.id) || (ctx.member && ctx.member.id) || ctx.userId || '',
  );
  const user = discordId ? await store.getUserByDiscord(discordId) : null;

  if (!user) {
    await reply(registerPanel(ctx));
    return null;
  }
  if (isSuspended(user)) {
    await reply(suspendedPanel());
    return null;
  }
  if (!isFullyVerified(user, cfg(ctx))) {
    await reply(verifyPanel(ctx, user));
    return null;
  }
  return user;
}

/** Fetch the caller's billing user (or null) without replying. */
async function currentUser(ctx) {
  const store = getStore(ctx);
  if (!store) return null;
  const discordId = String(
    (ctx && ctx.user && ctx.user.id) ||
      (ctx && ctx.member && ctx.member.id) ||
      (ctx && ctx.userId) ||
      '',
  );
  if (!discordId) return null;
  try {
    return (await store.getUserByDiscord(discordId)) || null;
  } catch {
    return null;
  }
}

module.exports = {
  // core
  registerAccount,
  issueOtp,
  verifyOtp,
  resendOtp,
  isFullyVerified,
  verificationRequirement,
  requireVerified,
  auditLog,
  // helpers for commands / interaction handler
  currentUser,
  isDmVerified,
  isEmailVerified,
  isSuspended,
  validateRegistration,
  buildRegisterModal,
  buildVerifyModal,
  registerPanel,
  verifyPanel,
  dmClosedPanel,
  suspendedPanel,
  accountPanel,
  formatMoney,
  walletBalanceText,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  RESEND_COOLDOWN_MS,
};
