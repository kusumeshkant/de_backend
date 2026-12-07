'use strict';

const mongoose = require('mongoose');

/**
 * TaxRule — global, platform-managed GST rule (02 §2.1, 18).
 *
 * A product points at a rule by `code` (Product.taxRuleCode, WP-04). Several
 * versions of one code may exist with different effective windows; the window
 * is half-open: effectiveFrom ≤ invoice time < effectiveTo (null = open).
 * Old versions are never deleted: returns of old sales reverse at the old rate.
 * Pick the version with taxEngine.resolveRule or TaxRule.findEffective.
 */

const slabSchema = new mongoose.Schema({
  // Ex-GST value per piece (or per pair), in paise; null = no upper bound.
  upToPaise:   { type: Number, default: null, validate: { validator: (v) => v === null || Number.isSafeInteger(v), message: 'upToPaise must be integer paise' } },
  ratePercent: { type: Number, required: true, min: 0 },
}, { _id: false });

const taxRuleSchema = new mongoose.Schema({
  code:          { type: String, required: true, trim: true },          // 'APPAREL_SLAB_2500'
  description:   { type: String },
  type:          { type: String, enum: ['fixed', 'slab_by_unit_value', 'exempt', 'nil'], required: true },
  ratePercent:   { type: Number, min: 0 },                              // for 'fixed'
  slabs:         { type: [slabSchema], default: undefined },            // for 'slab_by_unit_value'
  // Transaction value excluding GST (CBIC FAQ Q33, 18 §2). The only basis allowed.
  slabBasis:     { type: String, enum: ['sale_value_excl_tax'], default: 'sale_value_excl_tax' },
  cessPercent:   { type: Number, default: 0, min: 0 },
  effectiveFrom: { type: Date, required: true },
  effectiveTo:   { type: Date, default: null },
  source:        { type: String },                                      // notification reference
}, { timestamps: true });

taxRuleSchema.index({ code: 1, effectiveFrom: -1 }, { unique: true });

taxRuleSchema.pre('validate', function checkShape(next) {
  if (this.type === 'fixed' && (this.ratePercent === undefined || this.ratePercent === null)) {
    return next(new Error(`TaxRule ${this.code}: a fixed rule needs ratePercent`));
  }
  if (this.type === 'slab_by_unit_value') {
    const slabs = this.slabs || [];
    if (slabs.length < 2) return next(new Error(`TaxRule ${this.code}: a slab rule needs at least two slabs`));
    const sorted = [...slabs].sort((a, b) => a.ratePercent - b.ratePercent);
    const openEnded = sorted.filter((s) => s.upToPaise === null);
    if (openEnded.length !== 1 || sorted[sorted.length - 1].upToPaise !== null) {
      return next(new Error(`TaxRule ${this.code}: exactly the highest-rate slab must be open-ended`));
    }
  }
  if (this.effectiveTo && this.effectiveTo <= this.effectiveFrom) {
    return next(new Error(`TaxRule ${this.code}: effectiveTo must be after effectiveFrom`));
  }
  return next();
});

/**
 * The version of `code` in force at `at` (lean plain object), or null.
 * @param {string} code
 * @param {Date} at   invoice time (the caller's clock, never read here)
 */
taxRuleSchema.statics.findEffective = function findEffective(code, at) {
  return this.findOne({
    code,
    effectiveFrom: { $lte: at },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gt: at } }],
  }).sort({ effectiveFrom: -1 }).lean();
};

module.exports = mongoose.models.TaxRule || mongoose.model('TaxRule', taxRuleSchema);
