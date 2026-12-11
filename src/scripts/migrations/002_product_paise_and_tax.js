'use strict';

/**
 * M02: integer paise and a tax rule on every Product (WP-04, 02 §1.2 and §4).
 *
 * - pricePaise = price in paise; mrpPaise = mrp in paise, or null when mrp is
 *   0 / missing ("no MRP set"). Recomputed when they disagree with the rupees,
 *   which stay authoritative until the admin writes paise.
 * - priceIsTaxInclusive = true where missing.
 * - taxRuleCode, only where missing, from the category map below (keywords in
 *   category.main / category.sub). Products it cannot place are listed; with
 *   --default-rule=CODE they get CODE instead. The owner confirms every rule in
 *   the admin before go-live (02 §4): a product without a rule cannot be sold
 *   (POS-TAX-011, PRODUCT_TAX_MISSING).
 * - Prices above MRP are listed: the tax engine refuses to sell them.
 * - HSN is never guessed.
 *
 * Dry run is the default:
 *   node src/scripts/migrations/002_product_paise_and_tax.js [--dry-run]
 *   node src/scripts/migrations/002_product_paise_and_tax.js --apply [--default-rule=GST_18]
 * Idempotent: a second run changes nothing.
 */

const { toPaise } = require('../../utils/money');

// Checked in order; the first match wins. Footwear first, so "sports shoes"
// is not taken as apparel. Words are matched whole, case-insensitive.
const CATEGORY_MAP = Object.freeze([
  {
    code: 'FOOTWEAR_SLAB_2500',
    words: ['footwear', 'shoe', 'shoes', 'sneaker', 'sneakers', 'sandal', 'sandals', 'slipper', 'slippers',
      'flip-flops', 'flipflops', 'boots', 'loafers', 'heels', 'chappal', 'chappals', 'juttis', 'mojaris'],
  },
  {
    code: 'APPAREL_SLAB_2500',
    words: ['apparel', 'clothing', 'clothes', 'garment', 'garments', 'fashion', 'wear', 'menswear', 'womenswear',
      'kidswear', 'ethnic', 'western', 'shirt', 'shirts', 't-shirt', 't-shirts', 'tshirt', 'tshirts', 'tee', 'tees',
      'top', 'tops', 'jeans', 'trousers', 'pants', 'shorts', 'dress', 'dresses', 'kurta', 'kurtas', 'kurti', 'kurtis',
      'saree', 'sarees', 'lehenga', 'skirt', 'skirts', 'jacket', 'jackets', 'sweater', 'sweaters', 'hoodie', 'hoodies',
      'sweatshirt', 'sweatshirts', 'innerwear', 'lingerie', 'nightwear', 'sleepwear', 'activewear', 'sportswear',
      'socks', 'leggings', 'blazer', 'blazers', 'suit', 'suits', 'dupatta', 'dupattas', 'polo', 'polos', 'track'],
  },
]);

function words(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
}

/** taxRuleCode for a product's category, or null when the map cannot place it. */
function ruleForCategory(category) {
  const found = new Set([...words(category && category.main), ...words(category && category.sub)]);
  for (const { code, words: ws } of CATEGORY_MAP) if (ws.some((w) => found.has(w))) return code;
  return null;
}

const paise = (rupees) => {
  const n = Number(rupees);
  return Number.isFinite(n) && n >= 0 ? toPaise(n) : null;
};
const mrpPaiseOf = (rupees) => {
  const n = Number(rupees);
  return Number.isFinite(n) && n > 0 ? toPaise(n) : null;
};

/** The $set for one product, and notes for the report. */
function planProduct(p, { defaultRule = null } = {}) {
  const set = {};
  const notes = [];
  const pricePaise = paise(p.price);
  if (pricePaise !== null && p.pricePaise !== pricePaise) set.pricePaise = pricePaise;
  const mrpPaise = mrpPaiseOf(p.mrp);
  if ((p.mrpPaise ?? null) !== mrpPaise) set.mrpPaise = mrpPaise;
  if (p.priceIsTaxInclusive === undefined || p.priceIsTaxInclusive === null) set.priceIsTaxInclusive = true;

  if (!p.taxRuleCode) {
    const code = ruleForCategory(p.category) || defaultRule;
    if (code) set.taxRuleCode = code;
    else notes.push('unmapped');
  }
  if (mrpPaise !== null && pricePaise !== null && pricePaise > mrpPaise) notes.push('aboveMrp');
  return { set, notes };
}

/**
 * @param {{apply: boolean, Product: import('mongoose').Model, defaultRule?: string|null, log?: Function}} opts
 */
async function run({ apply, Product, defaultRule = null, log = console.log }) {
  const products = await Product.find({})
    .select('barcode name storeId category mrp price mrpPaise pricePaise priceIsTaxInclusive taxRuleCode').lean();
  log(`=== M02 Product paise + tax rule (${apply ? 'APPLY' : 'DRY RUN'})${defaultRule ? ` default rule ${defaultRule}` : ''} ===`);
  const counts = { products: products.length, toUpdate: 0, updated: 0, ruleAssigned: {}, unmapped: 0, aboveMrp: 0 };
  const unmappedCats = new Map();
  for (const p of products) {
    const { set, notes } = planProduct(p, { defaultRule });
    if (set.taxRuleCode) counts.ruleAssigned[set.taxRuleCode] = (counts.ruleAssigned[set.taxRuleCode] || 0) + 1;
    if (notes.includes('unmapped')) {
      counts.unmapped += 1;
      const k = `${(p.category && p.category.main) || '(none)'} / ${(p.category && p.category.sub) || '(none)'}`;
      unmappedCats.set(k, (unmappedCats.get(k) || 0) + 1);
    }
    if (notes.includes('aboveMrp')) {
      counts.aboveMrp += 1;
      log(`  ABOVE MRP ${p.barcode} ${p.name}: price ${p.price} > mrp ${p.mrp} (cannot be sold until fixed)`);
    }
    if (Object.keys(set).length) {
      counts.toUpdate += 1;
      if (apply) {
        await Product.updateOne({ _id: p._id }, { $set: set });
        counts.updated += 1;
      }
    }
  }
  for (const [code, n] of Object.entries(counts.ruleAssigned)) log(`  RULE  ${code}: ${n} products`);
  for (const [cat, n] of unmappedCats) log(`  NO RULE (category ${cat}): ${n} products; set in the admin, or re-run with --default-rule=CODE`);
  log(`  counts: products ${counts.products}, to update ${counts.toUpdate}, updated ${counts.updated}, without a rule ${counts.unmapped}, above MRP ${counts.aboveMrp}`);
  if (!apply) log('  DRY RUN: nothing written. Re-run with --apply to write.');
  return counts;
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../../db/connection');
  const Product = require('../../models/Product');
  const TaxRule = require('../../models/TaxRule');
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  const arg = argv.find((a) => a.startsWith('--default-rule='));
  const defaultRule = arg ? arg.slice('--default-rule='.length).trim().toUpperCase() : null;
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI environment variable is not set');
  await connectDB(process.env.MONGO_URI);
  try {
    const codes = [...new Set([...CATEGORY_MAP.map((m) => m.code), ...(defaultRule ? [defaultRule] : [])])];
    const known = await TaxRule.distinct('code', { code: { $in: codes } });
    const missing = codes.filter((c) => !known.includes(c));
    if (missing.length) throw new Error(`TaxRule codes not seeded: ${missing.join(', ')}. Run migration 003 first.`);
    await run({ apply, Product, defaultRule });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`M02 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { run, planProduct, ruleForCategory, CATEGORY_MAP };
