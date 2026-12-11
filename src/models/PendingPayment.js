const mongoose = require('mongoose');

// The server's record of what a Razorpay order is for. createOrder builds the
// Order ONLY from this record — never from client arguments (A3).
//
// Status (02 §1.6, 07 §2.2):
//   pending  → Razorpay order created, nothing paid yet (TTL deletes it after 30 min)
//   failed   → a payment attempt failed (payment.failed webhook); a later attempt
//              on the same Razorpay order may still succeed
//   captured → Razorpay captured the money (webhook); the order is being built
//   consumed → the Order exists (or is being written), exactly once
// Every status except pending has expiresAt unset, so the TTL index never
// deletes a record that money touched (POS-PAY-014).
const pendingPaymentSchema = new mongoose.Schema({
  razorpayOrderId: { type: String, required: true, unique: true, index: true },
  userId:          { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  storeId:         { type: mongoose.Schema.Types.ObjectId, required: true },
  // Server-built line items: { barcode, name, mrp, price, quantity, sku, description }
  // with name and price taken from the catalogue, not from the client.
  items:           { type: Array, required: true },
  subtotal:        { type: Number },               // before discount
  discountAmount:  { type: Number, default: 0 },
  total:           { type: Number },               // discounted subtotal (S-7: total + tax = serverTotal)
  tax:             { type: Number },
  serverTotal:     { type: Number, required: true }, // grand total actually charged
  amountPaise:     { type: Number },
  discountCode:    { type: String, default: null },
  // GST engine output for this cart (WP-04, 04 §5.1): version, pricedAt,
  // scheme, docType, totals (integer paise), taxSummary, warnings. Per-line tax
  // is on each item. Null on records priced before WP-04 (flat 18% on top).
  taxQuote:        { type: Object, default: null },
  status:          { type: String, enum: ['pending', 'failed', 'captured', 'consumed'], default: 'pending' },
  razorpayPaymentId: { type: String, default: null },
  capturedAt:      { type: Date, default: null },
  consumedAt:      { type: Date, default: null },
  failedAt:        { type: Date, default: null },
  lastFailedPaymentId: { type: String, default: null },
  lastPaymentError:    { type: String, default: null },
  expiresAt:       { type: Date, default: () => new Date(Date.now() + 30 * 60 * 1000) },
}, { timestamps: true });

// Auto-delete abandoned pending payments after 30 minutes. Every transition out
// of 'pending' unsets expiresAt, so paid / failed records are kept for audit.
pendingPaymentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('PendingPayment', pendingPaymentSchema);
