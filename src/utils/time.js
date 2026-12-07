'use strict';

/**
 * IST date helpers without a new dependency (19 §4.1.2).
 * India Standard Time is UTC+05:30 all year (no daylight saving), so a fixed
 * offset is exact. All functions are pure: the caller passes the instant.
 */

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function toDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new TypeError(`not a valid date: ${value}`);
  return d;
}

/** The IST wall-clock parts of an instant. */
function istParts(value) {
  const shifted = new Date(toDate(value).getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1, // 1-12
    day: shifted.getUTCDate(),
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** The IST business day of an instant, as 'YYYY-MM-DD'. */
function businessDay(value) {
  const { year, month, day } = istParts(value);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * The Indian financial year (1 April – 31 March, IST) of an instant, as the
 * 4-character code used in document numbers: FY 2026-27 → "2627".
 */
function financialYear(value) {
  const { year, month } = istParts(value);
  const start = month >= 4 ? year : year - 1;
  return `${pad2(start % 100)}${pad2((start + 1) % 100)}`;
}

/** The UTC instant of IST midnight at the start of `day` ('YYYY-MM-DD'). */
function istMidnightUtc(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new TypeError(`day must be 'YYYY-MM-DD', got ${day}`);
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const check = new Date(utc);
  if (check.getUTCMonth() + 1 !== Number(m[2]) || check.getUTCDate() !== Number(m[3])) {
    throw new TypeError(`not a calendar day: ${day}`);
  }
  return new Date(utc - IST_OFFSET_MS);
}

module.exports = { IST_OFFSET_MS, istParts, businessDay, financialYear, istMidnightUtc };
