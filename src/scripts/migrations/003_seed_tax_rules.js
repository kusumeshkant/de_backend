'use strict';

/**
 * M03 — seed the global TaxRule collection (02 §2.1 and §4, 18 §1, 18 §8 item 7).
 *
 * Dry run is the default: it only prints what it would insert.
 *   node src/scripts/migrations/003_seed_tax_rules.js [--dry-run]  # dry run (default)
 *   node src/scripts/migrations/003_seed_tax_rules.js --apply    # write
 *
 * Idempotent: a rule is keyed by (code, effectiveFrom). Existing versions are
 * never overwritten (tax history is immutable); a version whose content differs
 * from this seed is reported as DIFFERS so a human decides. To change a rate,
 * add a NEW version with a later effectiveFrom and close the old one.
 *
 * Every rate here must be confirmed by the store's CA before release (18 §9).
 */

const { istMidnightUtc } = require('../../utils/time');

const GST_START = istMidnightUtc('2017-07-01');
const REFORM_2025 = istMidnightUtc('2025-09-22'); // GST Council 56th meeting rates in force
const FOOTWEAR_2022 = istMidnightUtc('2022-01-01');

const N9_2025 = 'Notification 9/2025-Central Tax (Rate), 17 Sep 2025; GST Council 56th meeting (18 §1)';
const N1_2017 = 'Notification 1/2017-Central Tax (Rate) as amended';

const fixed = (code, ratePercent, description, from, to, source) => ({
  code, description, type: 'fixed', ratePercent, cessPercent: 0,
  effectiveFrom: from, effectiveTo: to, source,
});

const slab = (code, limitRupees, lowRate, highRate, description, from, to, source) => ({
  code, description, type: 'slab_by_unit_value',
  slabs: [
    { upToPaise: limitRupees * 100, ratePercent: lowRate },
    { upToPaise: null, ratePercent: highRate },
  ],
  slabBasis: 'sale_value_excl_tax', cessPercent: 0,
  effectiveFrom: from, effectiveTo: to, source,
});

const RULES = Object.freeze([
  fixed('GST_0', 0, 'Nil-rated goods (0%)', GST_START, null, N1_2017),
  fixed('GST_3', 3, 'Gold / silver jewellery (3%)', GST_START, null, N1_2017),
  fixed('GST_5', 5, 'Goods at 5%', GST_START, null, N1_2017),
  fixed('GST_12', 12, 'Goods at 12% (slab removed from 22 Sep 2025; kept to reverse old sales)', GST_START, REFORM_2025, N1_2017),
  fixed('GST_18', 18, 'Goods at 18%', GST_START, null, N1_2017),
  fixed('GST_28', 28, 'Goods at 28% (slab removed from 22 Sep 2025; kept to reverse old sales)', GST_START, REFORM_2025, N1_2017),
  fixed('GST_40', 40, 'Goods at 40% (special rate from 22 Sep 2025)', REFORM_2025, null, N9_2025),
  slab('APPAREL_SLAB_2500', 2500, 5, 18,
    'Apparel, ch. 61/62 and made-up textiles/sets ch. 63: 5% up to ₹2,500 per piece (ex-GST), 18% above',
    REFORM_2025, null, `${N9_2025}, entries 388-390`),
  slab('FOOTWEAR_SLAB_2500', 2500, 5, 18,
    'Footwear, ch. 64: 5% up to ₹2,500 per pair (ex-GST), 18% above',
    REFORM_2025, null, `${N9_2025}, entry 392`),
  slab('APPAREL_SLAB_1000', 1000, 5, 12,
    'Apparel before 22 Sep 2025: 5% up to ₹1,000 per piece, 12% above (reversal of old sales only)',
    GST_START, REFORM_2025, `${N1_2017} (18 §1); CA to confirm`),
  // 02 §2.1 lists 5%/12% for the old footwear rule; the rate in force from
  // 1 Jan 2022 was 12% up to ₹1,000 per pair and 18% above (Notification
  // 14/2021-CT(R)). Seeded that way and flagged for the CA (WP-02 PR).
  slab('FOOTWEAR_SLAB_1000', 1000, 12, 18,
    'Footwear 1 Jan 2022 – 21 Sep 2025: 12% up to ₹1,000 per pair, 18% above (reversal of old sales only)',
    FOOTWEAR_2022, REFORM_2025, 'Notification 14/2021-Central Tax (Rate); CA to confirm'),
  {
    code: 'EXEMPT', description: 'Exempt supply (no GST)', type: 'exempt', cessPercent: 0,
    effectiveFrom: GST_START, effectiveTo: null, source: N1_2017,
  },
]);

const time = (d) => (d == null ? null : new Date(d).getTime());

/** The fields that define a rule's tax behaviour, normalised for comparison. */
function fingerprint(r) {
  return JSON.stringify({
    type: r.type,
    ratePercent: r.ratePercent == null ? null : r.ratePercent,
    slabs: (r.slabs || []).map((s) => [s.upToPaise == null ? null : s.upToPaise, s.ratePercent]),
    cessPercent: r.cessPercent || 0,
    effectiveTo: time(r.effectiveTo),
  });
}

/**
 * Pure planning step: which seed rules to insert, which exist, which differ.
 * @param {Object[]} existing  TaxRule documents already in the database
 * @param {Object[]} [rules=RULES]
 */
function planSeed(existing, rules = RULES) {
  const plan = { insert: [], same: [], differs: [] };
  for (const rule of rules) {
    const found = existing.find((e) => e.code === rule.code && time(e.effectiveFrom) === time(rule.effectiveFrom));
    if (!found) plan.insert.push(rule);
    else if (fingerprint(found) === fingerprint(rule)) plan.same.push(rule);
    else plan.differs.push({ rule, existing: found });
  }
  return plan;
}

/**
 * @param {{apply: boolean, TaxRule: import('mongoose').Model, log?: Function}} opts
 */
async function run({ apply, TaxRule, log = console.log }) {
  const existing = await TaxRule.find({ code: { $in: RULES.map((r) => r.code) } }).lean();
  const plan = planSeed(existing);
  const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : 'open');
  log(`=== M03 seed TaxRule (${apply ? 'APPLY' : 'DRY RUN'}) ===`);
  for (const r of plan.insert) log(`  INSERT  ${r.code} from ${day(r.effectiveFrom)} to ${day(r.effectiveTo)}`);
  for (const r of plan.same) log(`  SKIP    ${r.code} from ${day(r.effectiveFrom)} (already present)`);
  for (const { rule } of plan.differs) log(`  DIFFERS ${rule.code} from ${day(rule.effectiveFrom)} (left unchanged; review by hand)`);
  log(`  counts: insert ${plan.insert.length}, skip ${plan.same.length}, differs ${plan.differs.length}`);

  if (apply && plan.insert.length) {
    await TaxRule.insertMany(plan.insert.map((r) => ({ ...r })), { ordered: true });
    log(`  inserted ${plan.insert.length}`);
  } else if (!apply) {
    log('  DRY RUN: nothing written. Re-run with --apply to write.');
  }
  return plan;
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../../db/connection');
  const TaxRule = require('../../models/TaxRule');
  const apply = argv.includes('--apply') && !argv.includes('--dry-run'); // dry run unless --apply alone
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) throw new Error('MONGO_URI environment variable is not set');
  await connectDB(mongoUri);
  try {
    await run({ apply, TaxRule });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`M03 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { RULES, planSeed, run, fingerprint };
