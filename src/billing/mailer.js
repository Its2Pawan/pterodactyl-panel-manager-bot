'use strict';

/**
 * SMTP mailer for billing (email verification OTPs).
 *
 * Driven by `config.smtp` — { host, port, secure, user, pass, from }
 * (env: SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS /
 * SMTP_FROM). When SMTP is not configured, email verification is
 * simply unavailable: `isSmtpConfigured()` returns false and the send
 * helpers throw an error with code 'SMTP_NOT_CONFIGURED' so callers
 * can fall back to DM verification.
 *
 * nodemailer is required lazily so the bot still boots (without
 * email) if the dependency has not been installed yet.
 *
 * Author: Its2Pawan
 */

/** Accept either the full config or just config.smtp. */
function smtpOf(config) {
  if (!config) return {};
  return config.smtp && typeof config.smtp === 'object'
    ? config.smtp
    : config;
}

/**
 * Is SMTP usable? Needs at least a host and credentials; `from`
 * falls back to the SMTP user.
 *
 * @param {object} config Full bot config (or config.smtp).
 * @returns {boolean}
 */
function isSmtpConfigured(config) {
  const smtp = smtpOf(config);
  return Boolean(smtp.host && smtp.user && smtp.pass);
}

function notConfiguredError() {
  const err = new Error(
    'SMTP is not configured — set SMTP_HOST, SMTP_USER and SMTP_PASS in .env.',
  );
  err.code = 'SMTP_NOT_CONFIGURED';
  return err;
}

/**
 * Build a nodemailer transporter from config.smtp.
 * @throws err.code 'SMTP_NOT_CONFIGURED' when host/user/pass missing.
 */
function createTransporter(config) {
  if (!isSmtpConfigured(config)) throw notConfiguredError();
  const smtp = smtpOf(config);

  let nodemailer;
  try {
    nodemailer = require('nodemailer');
  } catch {
    const err = new Error(
      'nodemailer is not installed — run `npm install` to enable email.',
    );
    err.code = 'SMTP_NOT_INSTALLED';
    throw err;
  }

  const port = Number(smtp.port) || 587;
  return nodemailer.createTransport({
    host: smtp.host,
    port,
    secure: smtp.secure !== undefined ? Boolean(smtp.secure) : port === 465,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });
}

/**
 * Send an email-verification OTP.
 *
 * @param {object} config Full bot config (or config.smtp).
 * @param {{to: string, username?: string, code: string}} mail
 * @returns {Promise<object>} nodemailer send info.
 * @throws err.code 'SMTP_NOT_CONFIGURED' when SMTP is not set up.
 */
async function sendOtpEmail(config, { to, username, code } = {}) {
  const smtp = smtpOf(config);
  const transporter = createTransporter(config);
  const from = smtp.from || smtp.user;
  const greeting = username ? `Hi ${username},` : 'Hi,';

  return transporter.sendMail({
    from,
    to,
    subject: 'Your verification code',
    text: [
      greeting,
      '',
      `Your verification code is: ${code}`,
      '',
      'It expires in 10 minutes. If you did not request this, ignore this email.',
    ].join('\n'),
    html: [
      `<p>${greeting}</p>`,
      `<p>Your verification code is:</p>`,
      `<p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p>`,
      `<p>It expires in 10 minutes. If you did not request this, ignore this email.</p>`,
    ].join('\n'),
  });
}

/**
 * Check the SMTP connection/credentials without sending mail.
 *
 * @param {object} config Full bot config (or config.smtp).
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function verifySmtp(config) {
  if (!isSmtpConfigured(config)) {
    return { ok: false, error: 'SMTP is not configured.' };
  }
  try {
    const transporter = createTransporter(config);
    await transporter.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = {
  isSmtpConfigured,
  createTransporter,
  sendOtpEmail,
  verifySmtp,
};
