'use strict';

const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * Invoice / bill of supply (02 §2.4, 05). Issued invoices are immutable
 * (POS-INV-007). The hooks below refuse every write except the few the spec
 * allows, so no service, resolver or script can change lines or totals:
 *
 *   $set   status: 'cancelled' (with cancel.*), pdfKey, syncedAt
 *          a cancel only matches an invoice whose status is still 'issued'
 *          (the hook adds that to the filter), so cancelling twice changes nothing
 *   $inc   printCount, lines.<i | $ | $[]>.returnedQty
 *
 * Deletes, replaces and save() of an existing document are refused.
 */

const lineSchema = new Schema({
  lineNo: { type: Number, required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'Product' },
  barcode: String,
  sku: String,
  name: { type: String, required: true },
  hsn: String,
  uom: { type: String, default: 'PCS' },
  size: String,
  color: String,
  qty: { type: Number, min: 1, required: true },
  mrpPaise: Number,
  unitPricePaise: { type: Number, required: true },   // tag price, tax-inclusive
  lineDiscountPaise: { type: Number, default: 0 },
  billDiscountSharePaise: { type: Number, default: 0 },
  lineTotalPaise: { type: Number, required: true },   // qty × unit − discounts, tax-inclusive
  taxRuleCode: String,
  ratePercent: { type: Number, default: 0 },
  cessPercent: { type: Number, default: 0 },
  taxablePaise: { type: Number, required: true },
  cgstPaise: { type: Number, default: 0 },
  sgstPaise: { type: Number, default: 0 },
  igstPaise: { type: Number, default: 0 },
  cessPaise: { type: Number, default: 0 },
  salespersonId: { type: Schema.Types.ObjectId, ref: 'User' },
  returnedQty: { type: Number, default: 0 },          // the only line field that changes (returnService)
}, { _id: true });

const invoiceSchema = new Schema({
  clientId: { type: String, required: true },          // scan-and-go: 'scan_go:<orderId>'
  storeId: { type: Schema.Types.ObjectId, ref: 'Store', required: true },
  deviceId: { type: Schema.Types.ObjectId, ref: 'Device', default: null },
  shiftId: { type: Schema.Types.ObjectId, default: null },
  channel: { type: String, enum: ['counter', 'scan_go'], required: true },
  orderId: { type: Schema.Types.ObjectId, ref: 'Order' },
  docType: { type: String, enum: ['INV', 'BOS'], required: true },
  number: { type: String, required: true, maxlength: 16 },
  fy: { type: String, required: true },
  issuedAt: { type: Date, required: true },
  createdOfflineAt: Date,
  syncedAt: Date,
  cashierId: { type: Schema.Types.ObjectId, ref: 'User' },
  cashierName: String,
  seller: {                                             // snapshot of the Store at issue (POS-INV-006)
    legalName: String, tradeName: String, gstin: String, stateCode: String, address: String,
    gstScheme: String, aatoBand: String, invoiceFooter: String, returnPolicyDays: Number, phone: String,
  },
  sellerProfileIncomplete: { type: Boolean, default: false }, // GSTIN / legal name / state missing at issue
  customer: {
    customerId: Schema.Types.ObjectId, name: String, phone: String, gstin: String, stateCode: String, address: String,
  },
  placeOfSupplyStateCode: String,
  supplyType: { type: String, enum: ['B2C', 'B2B'], default: 'B2C' },
  heading: String,                                      // composition: Rule 5(1)(g) line
  lines: { type: [lineSchema], validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'an invoice needs at least one line' } },
  billDiscount: {
    type: { type: String, enum: ['percent', 'amount'] },
    value: Number, approvedBy: Schema.Types.ObjectId, discountCode: String,
  },
  totals: {
    grossPaise: Number, discountPaise: Number, taxablePaise: Number,
    cgstPaise: Number, sgstPaise: Number, igstPaise: Number, cessPaise: Number, taxPaise: Number,
    roundOffPaise: Number, grandTotalPaise: { type: Number, required: true },
    paidPaise: Number, balanceDuePaise: { type: Number, default: 0 },
  },
  taxSummary: { type: [Schema.Types.Mixed], default: [] },
  paymentSummary: [{ _id: false, method: String, amountPaise: Number, ref: String }],
  status: { type: String, enum: ['issued', 'cancelled'], default: 'issued' },
  cancel: { at: Date, by: Schema.Types.ObjectId, reason: String, approvedBy: Schema.Types.ObjectId },
  taxEngineVersion: String,
  taxWarnings: { type: [String], default: [] },
  taxMismatch: { type: Boolean, default: false },
  taxMismatchDetail: Schema.Types.Mixed,
  pdfKey: String,
  printCount: { type: Number, default: 0 },
}, { timestamps: true });

invoiceSchema.index({ storeId: 1, clientId: 1 }, { unique: true });     // 19 §4.1.6
invoiceSchema.index({ storeId: 1, number: 1 }, { unique: true });
invoiceSchema.index({ storeId: 1, issuedAt: -1 });
invoiceSchema.index({ storeId: 1, 'customer.phone': 1 }, { sparse: true });
invoiceSchema.index({ storeId: 1, shiftId: 1 });
invoiceSchema.index({ orderId: 1 }, { unique: true, partialFilterExpression: { orderId: { $exists: true } } });

// ── Immutability ────────────────────────────────────────────────────────────

const SET_ALLOWED = [/^status$/, /^cancel$/, /^cancel\.(at|by|reason|approvedBy)$/, /^pdfKey$/, /^syncedAt$/, /^updatedAt$/];
const INC_ALLOWED = [/^printCount$/, /^lines\.(\d+|\$|\$\[\])\.returnedQty$/];
const SET_ON_INSERT_OK = /^createdAt$/; // timestamps on upsert

class InvoiceImmutableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvoiceImmutableError';
    this.code = 'INVOICE_IMMUTABLE';
  }
}

/**
 * Throws unless `update` only touches the fields an issued invoice may change.
 * Exported for tests and for services that want to check before writing.
 */
function assertAllowedInvoiceUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new InvoiceImmutableError('invoice: pipeline / replacement updates are refused');
  }
  let cancels = false;
  for (const [op, fields] of Object.entries(update)) {
    if (!op.startsWith('$')) throw new InvoiceImmutableError(`invoice: field ${op} cannot be changed`);
    const keys = Object.keys(fields || {});
    if (op === '$set') {
      for (const k of keys) {
        if (!SET_ALLOWED.some((re) => re.test(k))) throw new InvoiceImmutableError(`invoice: ${k} cannot be changed`);
        if (k === 'status' && fields[k] !== 'cancelled') throw new InvoiceImmutableError('invoice: status can only become cancelled');
        if (k === 'status' || k === 'cancel' || k.startsWith('cancel.')) cancels = true;
      }
      // cancel.* is written only by the cancel itself, never on its own.
      if (cancels && fields.status !== 'cancelled') throw new InvoiceImmutableError('invoice: cancel details are set only together with status cancelled');
    } else if (op === '$inc') {
      for (const k of keys) {
        if (!INC_ALLOWED.some((re) => re.test(k))) throw new InvoiceImmutableError(`invoice: ${k} cannot be changed`);
        if (!(Number.isInteger(fields[k]) && fields[k] > 0)) throw new InvoiceImmutableError(`invoice: ${k} can only increase`);
      }
    } else if (op === '$setOnInsert') {
      for (const k of keys) if (!SET_ON_INSERT_OK.test(k)) throw new InvoiceImmutableError(`invoice: ${k} cannot be changed`);
    } else {
      throw new InvoiceImmutableError(`invoice: ${op} is refused`);
    }
  }
  return { cancels };
}

function guardUpdate(next) {
  try {
    if (this.getOptions().upsert) throw new InvoiceImmutableError('invoice: upsert is refused (issue through invoiceService)');
    const { cancels } = assertAllowedInvoiceUpdate(this.getUpdate());
    if (cancels) {
      // Only an ISSUED invoice can be cancelled. Putting the condition in the
      // filter makes the check and the write one atomic step: a second (or a
      // concurrent) cancel matches nothing (matchedCount 0 / null returned).
      const asked = this.getFilter().status;
      if (asked !== undefined && asked !== 'issued') throw new InvoiceImmutableError('invoice: only an issued invoice can be cancelled');
      this.where({ status: 'issued' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

invoiceSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], guardUpdate);

const refuse = (what) => function refuseHook(next) { next(new InvoiceImmutableError(`invoice: ${what} is refused`)); };
invoiceSchema.pre(['deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove'], refuse('delete'));
invoiceSchema.pre(['replaceOne', 'findOneAndReplace'], refuse('replace'));
invoiceSchema.pre('deleteOne', { document: true, query: false }, refuse('delete'));
invoiceSchema.pre('save', function refuseResave(next) {
  if (!this.isNew) return next(new InvoiceImmutableError('invoice: save() of an issued invoice is refused'));
  return next();
});
invoiceSchema.pre('bulkWrite', refuse('bulkWrite'));

const Invoice = mongoose.models.Invoice || mongoose.model('Invoice', invoiceSchema);
Invoice.assertAllowedInvoiceUpdate = assertAllowedInvoiceUpdate;
Invoice.InvoiceImmutableError = InvoiceImmutableError;

module.exports = Invoice;
