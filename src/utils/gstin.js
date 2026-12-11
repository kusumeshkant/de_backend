'use strict';

/**
 * GSTIN checks (02 §1.1). A GSTIN is 15 characters:
 *   2 state digits · 10-character PAN · entity number · 'Z' · check character
 * The check character is the GSTN mod-36 checksum over the first 14.
 */

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The check character for the first 14 characters of a GSTIN. */
function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = CHARS.indexOf(first14[i]);
    if (v < 0) return null;
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

/** Upper-cases and trims; returns '' for non-strings. */
function normaliseGstin(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/** True when `value` has the GSTIN shape and a correct check character. */
function isValidGstin(value) {
  const g = normaliseGstin(value);
  return SHAPE.test(g) && gstinCheckChar(g.slice(0, 14)) === g[14];
}

module.exports = { isValidGstin, gstinCheckChar, normaliseGstin };
