const mongoose = require('mongoose');

const storeSchema = new mongoose.Schema({
  name: { type: String, required: true },
  storeCode: { type: String, unique: true, sparse: true },
  address: { type: String },
  imageUrl: { type: String },
  latitude: { type: Number },
  longitude: { type: Number },
  // GeoJSON location field — enables 2dsphere index for proper geo queries at scale.
  // Populated from latitude/longitude on store create/update. No default: a
  // { type: 'Point' } without coordinates is refused by the 2dsphere index
  // ("Can't extract geo keys"), so a store without a position has no location.
  location: {
    type: { type: String, enum: ['Point'] },
    coordinates: { type: [Number], default: undefined }, // [longitude, latitude]
  },
  // Physical context for mall/multi-store disambiguation
  floor: { type: String },
  buildingId: { type: String },
  isActive: { type: Boolean, default: true },
  // Firebase uid of the account that created this store.
  // Used by upgradeToAdmin to verify that a store-less admin is claiming a store
  // they actually created, rather than an arbitrary existing store by ID.
  // Null on stores created before this field was introduced — upgradeToAdmin
  // falls back to an "unclaimed" check for those.
  createdBy: { type: String, default: null },
  created_at: { type: Date, default: Date.now },

  // ── GST profile (WP-04, 02 §1.1) ─────────────────────────────────────────
  // Filled in by the admin GST profile page. Until then a store is priced as
  // 'regular' with GST split out of the shelf price (cartQuoteService).
  legalName:    { type: String, trim: true },
  tradeName:    { type: String, trim: true },
  gstin:        { type: String, uppercase: true, trim: true },
  stateCode:    { type: String, trim: true, match: [/^\d{2}$/, 'stateCode must be the 2-digit GST state code'] },
  gstScheme:    { type: String, enum: ['regular', 'composition', 'unregistered'], default: 'regular' },
  aatoBand:     { type: String, enum: ['le5cr', 'gt5cr'], default: 'le5cr' }, // HSN digits on invoices: 4 vs 6
  addressLines: { type: [String], default: undefined },
  city:         { type: String, trim: true },
  pincode:      { type: String, trim: true, match: [/^\d{6}$/, 'pincode must be 6 digits'] },
  phone:        { type: String, trim: true, match: [/^\+?[0-9][0-9 -]{5,18}[0-9]$/, 'phone must be 7-20 digits, spaces or dashes, optional leading +'] }, // optional, printed on invoices
  invoiceFooter:{ type: String, maxlength: 300 },
  returnPolicyDays: { type: Number, default: 7, min: 0 },
  pos: {
    enabled:            { type: Boolean, default: false },   // ADR-10
    roundOff:           { type: String, enum: ['nearest_rupee', 'none'], default: 'nearest_rupee' },
    allowNegativeStock: { type: Boolean, default: true },    // sales never blocked by a stock count error
    offlineWarnHours:   { type: Number, default: 24 },
    offlineBlockHours:  { type: Number, default: 72 },
    receiptWidthMm:     { type: Number, enum: [58, 80], default: 80 },
    approvalDiscountPercent: { type: Number, default: 20 },  // above this, manager approval
    cashVarianceAlertPaise:  { type: Number, default: 50000 }, // ₹500
  },
});

// GSTIN must be valid (shape + check character) and agree with stateCode; a
// store selling on the POS under a GST scheme must have one (02 §1.1).
const { isValidGstin } = require('../utils/gstin');

// location is stored only as a complete GeoJSON point.
storeSchema.pre('validate', function normaliseLocation(next) {
  const loc = this.location;
  const coords = loc && Array.isArray(loc.coordinates) ? loc.coordinates : [];
  if (coords.length === 2 && coords.every(Number.isFinite)) {
    if (!loc.type) this.set('location.type', 'Point');
  } else if (loc && (loc.type || coords.length)) {
    this.set('location', undefined);
  }
  next();
});

storeSchema.pre('validate', function checkGstProfile(next) {
  if (this.gstin === '') this.gstin = undefined;
  if (this.phone === '') this.phone = undefined;
  if (this.gstin) {
    if (!isValidGstin(this.gstin)) return next(new Error('GSTIN is not valid'));
    const fromGstin = this.gstin.slice(0, 2);
    if (!this.stateCode) this.stateCode = fromGstin;
    else if (this.stateCode !== fromGstin) return next(new Error(`stateCode ${this.stateCode} does not match the GSTIN (${fromGstin})`));
  } else if (this.gstScheme !== 'unregistered' && this.pos && this.pos.enabled) {
    return next(new Error('A GSTIN is required to use the POS unless the store is unregistered'));
  }
  return next();
});

// Geospatial index — required for nearbyStores at scale
storeSchema.index({ location: '2dsphere' }, { sparse: true });

module.exports = mongoose.model('Store', storeSchema);
