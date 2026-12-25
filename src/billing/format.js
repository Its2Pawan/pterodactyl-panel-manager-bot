'use strict';

/**
 * Money / date formatting for billing UI.
 *
 * Money is handled everywhere as integer minor units (paise/cents);
 * these helpers convert user input to minor units and minor units
 * back to a display string.
 *
 * Author: Its2Pawan
 */

const CURRENCY_SYMBOLS = {
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
};

/** Currencies whose minor unit is the whole unit (no fraction digits). */
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY']);

/**
 * Parse a user-typed amount into integer minor units.
 * Accepts "100", "100.5", "100.50", "₹1,000", "$ 25.99", 42, 9.99.
 * Rejects negatives, more than 2 decimal places, and junk.
 *
 * @param {string|number} input
 * @returns {number|null} Minor units, or null if unparseable.
 */
function parseAmountToMinor(input) {
  if (input === null || input === undefined) return null;

  const cleaned = String(input)
    .trim()
    .replace(/[₹$€£¥,\s]/g, '')
    .replace(/^[A-Za-z]{3}/, ''); // tolerate a leading currency code

  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;

  const [whole, fraction = ''] = cleaned.split('.');
  const minor =
    Number(whole) * 100 + Number(fraction.padEnd(2, '0') || '0');
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * Format minor units for display: formatMoney(10000, 'INR') → "₹100.00",
 * formatMoney(2599, 'USD') → "$25.99", formatMoney(1000, 'JPY') → "¥1,000"
 * (zero-decimal: the minor unit is the yen itself), unknown currencies
 * → "CUR 100.00". Negatives render as "-₹100.00".
 *
 * @param {number} minor
 * @param {string} [currency]
 * @returns {string}
 */
function formatMoney(minor, currency = 'INR') {
  const code = String(currency || 'INR').trim().toUpperCase() || 'INR';
  const decimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const value = (Number(minor) || 0) / 10 ** decimals;
  const locale = code === 'INR' ? 'en-IN' : 'en-US';
  const amount = Math.abs(value).toLocaleString(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const symbol = CURRENCY_SYMBOLS[code];
  const body = symbol ? `${symbol}${amount}` : `${code} ${amount}`;
  return value < 0 ? `-${body}` : body;
}

/**
 * Format an ISO timestamp for display in IST, e.g.
 * "25 Dec 2026, 8:46 pm". Returns "—" for missing/invalid input.
 *
 * @param {string|null|undefined} iso
 * @returns {string}
 */
function formatDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
}

module.exports = {
  CURRENCY_SYMBOLS,
  parseAmountToMinor,
  formatMoney,
  formatDate,
};
