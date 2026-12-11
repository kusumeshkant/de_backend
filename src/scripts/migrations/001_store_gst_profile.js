'use strict';

/**
 * M01: give every Store the GST profile fields of 02 §1.1 (WP-04).
 *
 * - Fills the missing defaults: gstScheme 'regular', aatoBand 'le5cr',
 *   returnPolicyDays 7, and the `pos` block with pos.enabled = false
 *   (existing pos values are kept).
 * - stateCode: taken from a valid GSTIN when it is missing.
 * - Reports what an owner still has to fill in on the admin GST profile page:
 *   stores with no GSTIN, an invalid GSTIN, no stateCode, or a stateCode that
 *   disagrees with the GSTIN. Those are never changed here.
 *
 * Dry run is the default:
 *   node src/scripts/migrations/001_store_gst_profile.js [--dry-run]   # report only
 *   node src/scripts/migrations/001_store_gst_profile.js --apply       # write
 * Idempotent: a second run changes nothing.
 */

const { isValidGstin, normaliseGstin } = require('../../utils/gstin');

const POS_DEFAULTS = Object.freeze({
  enabled: false,
  roundOff: 'nearest_rupee',
  allowNegativeStock: true,
  offlineWarnHours: 24,
  offlineBlockHours: 72,
  receiptWidthMm: 80,
  approvalDiscountPercent: 20,
  cashVarianceAlertPaise: 50000,
});

const TOP_DEFAULTS = Object.freeze({ gstScheme: 'regular', aatoBand: 'le5cr', returnPolicyDays: 7 });

/** The $set for one store (empty when nothing is missing) and its open issues. */
function planStore(store) {
  const set = {};
  const issues = [];
  for (const [k, v] of Object.entries(TOP_DEFAULTS)) if (store[k] === undefined || store[k] === null) set[k] = v;

  const pos = store.pos && typeof store.pos === 'object' ? store.pos : {};
  const missingPos = Object.keys(POS_DEFAULTS).filter((k) => pos[k] === undefined || pos[k] === null);
  if (missingPos.length) set.pos = { ...POS_DEFAULTS, ...Object.fromEntries(Object.entries(pos).filter(([, v]) => v != null)) };

  const gstin = normaliseGstin(store.gstin);
  if (!gstin) issues.push('no GSTIN');
  else if (!isValidGstin(gstin)) issues.push(`invalid GSTIN ${gstin}`);
  else if (!store.stateCode) set.stateCode = gstin.slice(0, 2);
  else if (store.stateCode !== gstin.slice(0, 2)) issues.push(`stateCode ${store.stateCode} ≠ GSTIN state ${gstin.slice(0, 2)}`);
  if (!store.stateCode && !set.stateCode) issues.push('no stateCode');

  return { set, issues };
}

/**
 * @param {{apply: boolean, Store: import('mongoose').Model, log?: Function}} opts
 * @returns {Promise<{stores: number, toUpdate: number, updated: number, needsOwner: number}>}
 */
async function run({ apply, Store, log = console.log }) {
  const stores = await Store.find({}).select('name storeCode gstin stateCode gstScheme aatoBand returnPolicyDays pos').lean();
  log(`=== M01 Store GST profile (${apply ? 'APPLY' : 'DRY RUN'}) ===`);
  let toUpdate = 0;
  let updated = 0;
  let needsOwner = 0;
  for (const s of stores) {
    const { set, issues } = planStore(s);
    const label = `${s.storeCode || s._id} ${s.name || ''}`.trim();
    if (Object.keys(set).length) {
      toUpdate += 1;
      log(`  SET   ${label}: ${Object.keys(set).join(', ')}`);
      if (apply) {
        await Store.updateOne({ _id: s._id }, { $set: set });
        updated += 1;
      }
    }
    if (issues.length) {
      needsOwner += 1;
      log(`  OWNER ${label}: ${issues.join('; ')}`);
    }
  }
  log(`  counts: stores ${stores.length}, to update ${toUpdate}, updated ${updated}, need the owner's GST profile ${needsOwner}`);
  if (!apply) log('  DRY RUN: nothing written. Re-run with --apply to write.');
  return { stores: stores.length, toUpdate, updated, needsOwner };
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../../db/connection');
  const Store = require('../../models/Store');
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI environment variable is not set');
  await connectDB(process.env.MONGO_URI);
  try {
    await run({ apply, Store });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`M01 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { run, planStore, POS_DEFAULTS, TOP_DEFAULTS };
