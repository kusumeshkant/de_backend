'use strict';

/**
 * Money helpers for POS code (WP-02, 19 §4.1.5).
 *
 * Every amount in new code is an integer number of paise. These helpers are
 * pure and exact: division and allocation use BigInt internally, so no float
 * rounding error can move a paisa. The Dart port (dq_pos_core lib/money.dart)
 * must give the same results; tests/fixtures/tax_cases.json checks that.
 */

class MoneyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MoneyError';
    this.code = 'INVALID_AMOUNT';
  }
}

function assertInt(value, name = 'amount') {
  if (!Number.isSafeInteger(value)) {
    throw new MoneyError(`${name} must be an integer number of paise, got ${value}`);
  }
  return value;
}

function assertNonNegInt(value, name = 'amount') {
  assertInt(value, name);
  if (value < 0) throw new MoneyError(`${name} must not be negative, got ${value}`);
  return value;
}

function toBig(value, name) {
  if (typeof value === 'bigint') return value;
  return BigInt(assertInt(value, name));
}

/**
 * Exact integer division rounded half away from zero ("half-up" for the
 * positive amounts the tax engine deals with).
 * @param {number|bigint} numerator
 * @param {number|bigint} denominator  must not be zero
 * @returns {number}
 */
function divRoundHalfUp(numerator, denominator) {
  const n = toBig(numerator, 'numerator');
  const d = toBig(denominator, 'denominator');
  if (d === 0n) throw new MoneyError('division by zero');
  const negative = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = (2n * an + ad) / (2n * ad);
  return Number(negative ? -q : q);
}

/**
 * Rupees (number or decimal string such as "999.50") to integer paise.
 * Strings are parsed digit by digit, so "0.29" is 29 paise, not 28.999….
 * More than two decimals are rounded half-up.
 */
function toPaise(rupees) {
  if (typeof rupees === 'number') {
    if (!Number.isFinite(rupees)) throw new MoneyError(`not a finite amount: ${rupees}`);
    // toFixed(6) removes binary noise (0.29 → "0.290000") before the exact parse.
    return toPaise(rupees.toFixed(6));
  }
  if (typeof rupees !== 'string') throw new MoneyError(`not an amount: ${rupees}`);
  const m = /^\s*(-)?(\d*)(?:\.(\d*))?\s*$/.exec(rupees);
  if (!m || (m[2] === '' && (m[3] === undefined || m[3] === ''))) {
    throw new MoneyError(`not an amount: "${rupees}"`);
  }
  const sign = m[1] ? -1n : 1n;
  const whole = BigInt(m[2] || '0');
  const frac = (m[3] || '').padEnd(3, '0');
  let paise = whole * 100n + BigInt(frac.slice(0, 2));
  const rest = frac.slice(2);
  if (rest.length && rest[0] >= '5') paise += 1n;
  const out = Number(sign * paise);
  if (!Number.isSafeInteger(out)) throw new MoneyError(`amount too large: ${rupees}`);
  return out === 0 ? 0 : out; // never -0
}

/** Integer paise to rupees as a number (display / legacy Float fields only). */
function fromPaise(paise) {
  assertInt(paise, 'paise');
  return paise / 100;
}

/** Integer paise to a fixed two-decimal string, e.g. 95143 → "951.43". */
function formatPaise(paise) {
  assertInt(paise, 'paise');
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Split `total` paise over `weights` in proportion to each weight, using the
 * largest-remainder method. The shares always sum to exactly `total`.
 * Ties on the remainder go to the earlier index. A weight of 0 gets 0.
 *
 * Example (04 T5): allocateProportionally(10000, [100000, 50000, 100]) → [6662, 3331, 7]
 *
 * @param {number} total     non-negative integer paise
 * @param {number[]} weights non-negative integers
 * @returns {number[]}
 */
function allocateProportionally(total, weights) {
  assertNonNegInt(total, 'total');
  if (!Array.isArray(weights)) throw new MoneyError('weights must be an array');
  weights.forEach((w, i) => assertNonNegInt(w, `weights[${i}]`));
  if (weights.length === 0) {
    if (total !== 0) throw new MoneyError('cannot allocate a non-zero total over no weights');
    return [];
  }
  const sum = weights.reduce((a, w) => a + BigInt(w), 0n);
  if (sum === 0n) {
    if (total !== 0) throw new MoneyError('cannot allocate a non-zero total over zero weights');
    return weights.map(() => 0);
  }
  const t = BigInt(total);
  const shares = [];
  const remainders = [];
  let allocated = 0n;
  weights.forEach((w, i) => {
    const product = t * BigInt(w);
    const share = product / sum;
    shares.push(share);
    remainders.push({ i, r: product % sum });
    allocated += share;
  });
  let left = t - allocated; // always < weights.length
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : (b.r > a.r ? 1 : -1)));
  for (let k = 0; left > 0n; k += 1, left -= 1n) {
    shares[remainders[k].i] += 1n;
  }
  return shares.map(Number);
}

/** Round paise to the nearest rupee, half-up (…49 down, …50 up). */
function roundToRupee(paise) {
  return divRoundHalfUp(paise, 100) * 100;
}

/**
 * A percentage as integer basis points (5 → 500, 0.25 → 25, 12.5 → 1250).
 * Rates and discounts are expressed this way so all tax maths stays integer.
 */
function percentToBasisPoints(percent, name = 'percent') {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) {
    throw new MoneyError(`${name} must be a non-negative number, got ${percent}`);
  }
  const bp = Math.round(percent * 100);
  if (Math.abs(bp - percent * 100) > 1e-6) {
    throw new MoneyError(`${name} may have at most two decimals, got ${percent}`);
  }
  return bp;
}

module.exports = {
  MoneyError,
  assertInt,
  assertNonNegInt,
  divRoundHalfUp,
  toPaise,
  fromPaise,
  formatPaise,
  allocateProportionally,
  roundToRupee,
  percentToBasisPoints,
};
