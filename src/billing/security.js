'use strict';

/**
 * Password / OTP / redeem-code security helpers for billing.
 *
 *   - Passwords: scrypt with a per-password random salt, stored as
 *     `scrypt$N$r$p$<salt b64>$<hash b64>` so parameters can be
 *     raised later without breaking old hashes.
 *   - OTPs: 6-digit codes from crypto.randomInt, stored only as a
 *     SHA-256 hash bound to the user id.
 *   - Redeem codes: `XXXX-XXXX-XXXX` from an unambiguous alphabet
 *     (no 0/O, 1/I/L) so users can type them from a screenshot.
 *
 * Author: Its2Pawan
 */

const crypto = require('node:crypto');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

/**
 * Hash a plaintext password for storage in users.password_hash.
 * @param {string} password
 * @returns {string} `scrypt$16384$8$1$<salt>$<hash>` (base64 parts)
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64'),
    hash.toString('base64'),
  ].join('$');
}

/**
 * Constant-time password check. Returns false (never throws) for a
 * wrong password or a malformed stored hash.
 *
 * @param {string} password
 * @param {string} storedHash Value produced by hashPassword().
 * @returns {boolean}
 */
function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, n, r, p, saltB64, hashB64] = parts;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = crypto.scryptSync(String(password), salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return (
      actual.length === expected.length &&
      crypto.timingSafeEqual(actual, expected)
    );
  } catch {
    return false;
  }
}

/**
 * Generate a 6-digit one-time code, e.g. "042917".
 * @returns {string}
 */
function generateOtp() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Hash an OTP for storage, bound to the user so a hash leaked from
 * one account cannot be replayed against another.
 *
 * @param {string} code
 * @param {number|string} userId
 * @returns {string} SHA-256 hex digest.
 */
function hashOtp(code, userId) {
  return crypto
    .createHash('sha256')
    .update(`${userId}:${String(code).trim()}`)
    .digest('hex');
}

/**
 * Constant-time OTP check against a hash from hashOtp().
 * @returns {boolean}
 */
function verifyOtpHash(code, userId, storedHash) {
  const actual = Buffer.from(hashOtp(code, userId), 'hex');
  let expected;
  try {
    expected = Buffer.from(String(storedHash || ''), 'hex');
  } catch {
    return false;
  }
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(actual, expected)
  );
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Generate a redeem code like "K7QX-9M2P-4RTW".
 * @returns {string}
 */
function generateCode() {
  const group = () =>
    Array.from(
      { length: 4 },
      () => CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)],
    ).join('');
  return `${group()}-${group()}-${group()}`;
}

module.exports = {
  hashPassword,
  verifyPassword,
  generateOtp,
  hashOtp,
  verifyOtpHash,
  generateCode,
};
