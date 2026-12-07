'use strict';

/**
 * M04: keep every PendingPayment that money touched (02 §4, POS-PAY-014).
 *
 * Unsets `expiresAt` on any PendingPayment that has a razorpayPaymentId, or a
 * status other than 'pending', so the 30-minute TTL index can never delete it.
 * Records created before WP-05 were already consumed with expiresAt unset by
 * createOrder; this catches any that were not.
 *
 * Dry run is the default:
 *   node src/scripts/migrations/004_pending_payment_captured.js [--dry-run]   # count only
 *   node src/scripts/migrations/004_pending_payment_captured.js --apply       # write
 * Idempotent: a second run finds nothing to change.
 */

const FILTER = Object.freeze({
  expiresAt: { $exists: true },
  $or: [
    { razorpayPaymentId: { $type: 'string' } },
    { status: { $in: ['captured', 'consumed', 'failed'] } },
  ],
});

/**
 * @param {{apply: boolean, PendingPayment: import('mongoose').Model, log?: Function}} opts
 * @returns {Promise<{matched: number, modified: number}>}
 */
async function run({ apply, PendingPayment, log = console.log }) {
  const matched = await PendingPayment.countDocuments(FILTER);
  log(`=== M04 PendingPayment: unset expiresAt on paid records (${apply ? 'APPLY' : 'DRY RUN'}) ===`);
  log(`  records that would lose expiresAt: ${matched}`);
  if (!apply) {
    log('  DRY RUN: nothing written. Re-run with --apply to write.');
    return { matched, modified: 0 };
  }
  if (matched === 0) return { matched, modified: 0 };
  const res = await PendingPayment.updateMany(FILTER, { $unset: { expiresAt: 1 } });
  const modified = res.modifiedCount ?? res.nModified ?? 0;
  log(`  updated ${modified}`);
  return { matched, modified };
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../../db/connection');
  const PendingPayment = require('../../models/PendingPayment');
  const apply = argv.includes('--apply') && !argv.includes('--dry-run'); // dry run unless --apply alone
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI environment variable is not set');
  await connectDB(process.env.MONGO_URI);
  try {
    await run({ apply, PendingPayment });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`M04 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { FILTER, run };
