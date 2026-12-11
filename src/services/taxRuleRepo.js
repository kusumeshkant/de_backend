'use strict';

/**
 * TaxRule lookup with a 10-minute in-memory cache (04 §2).
 *
 * The cache holds every version of a code, not the version picked for one
 * instant, so a rule whose effectiveFrom passes while cached is still chosen
 * correctly: the version is resolved for each call's `at` by
 * taxEngine.resolveRule. Rules change a few times a year; a new version is
 * seen within CACHE_MS on every instance.
 */

const TaxRule = require('../models/TaxRule');
const { resolveRule } = require('./taxEngine');

const CACHE_MS = 10 * 60 * 1000;

/** code → { loadedAt, versions: plain TaxRule objects } */
const cache = new Map();

/**
 * The rule in force at `at` for each code.
 * @param {string[]} codes   duplicates and empty values are ignored
 * @param {Date} at          invoice time (the caller's clock)
 * @param {{now?: number}} [opts]  now: cache clock, for tests
 * @returns {Promise<Map<string, Object|null>>} null when no version is in force
 */
async function resolveRules(codes, at, { now = Date.now() } = {}) {
  const wanted = [...new Set((codes || []).filter((c) => typeof c === 'string' && c))];
  const stale = wanted.filter((c) => {
    const hit = cache.get(c);
    return !hit || now - hit.loadedAt >= CACHE_MS;
  });
  if (stale.length) {
    const docs = await TaxRule.find({ code: { $in: stale } }).lean();
    for (const c of stale) cache.set(c, { loadedAt: now, versions: docs.filter((d) => d.code === c) });
  }
  const out = new Map();
  for (const c of wanted) out.set(c, resolveRule(cache.get(c).versions, c, at));
  return out;
}

function clearCache() {
  cache.clear();
}

module.exports = { resolveRules, clearCache, CACHE_MS };
