const mongoose = require('mongoose');

const productSchema = new mongoose.Schema({
  // ── Identification ──────────────────────────────
  barcode:     { type: String, required: true },
  sku:         { type: String, sparse: true },
  storeId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Store' },

  // ── Basic Info ──────────────────────────────────
  name:        { type: String, required: true },
  description: { type: String },
  brand:       { type: String },
  gender:      { type: String, enum: ['Men', 'Women', 'Unisex', null] },
  color:       { type: String },
  imageUrl:    { type: String },

  // ── Category (nested) ───────────────────────────
  category: {
    main: { type: String },
    sub:  { type: String },
  },

  // ── Size ────────────────────────────────────────
  size: {
    garment: { type: String },  // brand label e.g. "12" or "S"
    actual:  { type: String },  // real size  e.g. "L"
  },

  // ── Pricing ─────────────────────────────────────
  mrp:   { type: Number, required: true, default: 0 },  // original tag price
  price: { type: Number, required: true, default: 0 },  // selling price, tax-inclusive

  // ── GST and integer money (WP-04, 02 §1.2) ──────
  // Prices are tax-inclusive. mrpPaise / pricePaise mirror mrp / price and are
  // kept in step by the hooks below; the rupee fields stay authoritative until
  // the admin writes paise. A product needs taxRuleCode before it can be sold
  // (POS-TAX-011); migration 002 fills it from the category.
  hsn:                 { type: String, trim: true, match: [/^\d{4}(\d{2}){0,2}$/, 'HSN must be 4, 6 or 8 digits'] },
  taxRuleCode:         { type: String, trim: true, uppercase: true },   // TaxRule.code, e.g. 'APPAREL_SLAB_2500'
  priceIsTaxInclusive: { type: Boolean, default: true },
  mrpPaise:            { type: Number, validate: { validator: (v) => v == null || (Number.isSafeInteger(v) && v >= 0), message: 'mrpPaise must be whole paise' } },
  pricePaise:          { type: Number, validate: { validator: (v) => v == null || (Number.isSafeInteger(v) && v >= 0), message: 'pricePaise must be whole paise' } },
  costPricePaise:      { type: Number },                                // from purchases (Phase 2)
  uom:                 { type: String, enum: ['PCS', 'PAIR', 'SET', 'NOS'], default: 'PCS' },
  styleCode:           { type: String },                                // variant grouping (Phase 3)
  labelPrintedAt:      { type: Date },

  // ── Stock ───────────────────────────────────────
  stock:        { type: Number, default: 0 },
  reorderLevel: { type: Number, default: 5 },
  isAvailable:  { type: Boolean, default: true },

}, { timestamps: true });

// Barcode is unique per store, not globally
productSchema.index({ barcode: 1, storeId: 1 }, { unique: true });
// SKU is not unique — one style code maps to many variants (sizes/colors)
productSchema.index({ sku: 1, storeId: 1 });
// Offline delta sync (02 §1.2).
productSchema.index({ storeId: 1, updatedAt: 1 });

// ── Keep the paise mirrors in step with the rupee prices (WP-04) ────────────
// Rupees → paise exactly (utils/money). MRP 0 means "no MRP set": mrpPaise null.
const { toPaise } = require('../utils/money');

function paiseOf(rupees) {
  const n = Number(rupees);
  return Number.isFinite(n) && n >= 0 ? toPaise(n) : undefined;
}
function mrpPaiseOf(rupees) {
  const n = Number(rupees);
  return Number.isFinite(n) && n > 0 ? toPaise(n) : null;
}

productSchema.pre('save', function syncPaise(next) {
  if (this.isModified('price') || this.pricePaise == null) this.pricePaise = paiseOf(this.price);
  if (this.isModified('mrp') || this.mrpPaise === undefined) this.mrpPaise = mrpPaiseOf(this.mrp);
  next();
});

function syncPaiseInUpdate(next) {
  const u = this.getUpdate();
  if (!u || Array.isArray(u)) return next(); // aggregation-pipeline updates: left alone
  // A field may be set at the top level ({ price }) or under $set; timestamps
  // may already have added a $set, so read both.
  const val = (k) => (u.$set && u.$set[k] !== undefined ? u.$set[k] : u[k]);
  if (val('price') !== undefined && val('pricePaise') === undefined) {
    if (!u.$set) u.$set = {};
    u.$set.pricePaise = paiseOf(val('price'));
  }
  if (val('mrp') !== undefined && val('mrpPaise') === undefined) {
    if (!u.$set) u.$set = {};
    u.$set.mrpPaise = mrpPaiseOf(val('mrp'));
  }
  this.setUpdate(u);
  next();
}
productSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], syncPaiseInUpdate);

module.exports = mongoose.model('Product', productSchema);
