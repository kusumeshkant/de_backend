'use strict';

/**
 * Invoices (05). WP-06 issues the scan-and-go invoice (05 §2.3, POS-INV-001,
 * 004, 006); the counter `issue` flow (payments, shifts, stock ledger,
 * approvals) arrives with WP-08/09/12/14 and reuses buildLines / allocate.
 *
 * issueForOrder(orderId) is idempotent on the order: the Invoice has a unique
 * orderId and clientId 'scan_go:<orderId>', so the client callback, the
 * webhook and the reconcile job may all call it and get one invoice. Number
 * allocation, the Invoice insert, Order.invoiceId and the audit event are one
 * transaction: if anything fails, no number is used.
 */

const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Order = require('../models/Order');
const Store = require('../models/Store');
const logger = require('../utils/logger');
const { withTransaction, markTransient, abortWith } = require('../db/transaction');
const seriesService = require('./seriesService');
const auditService = require('./auditService');
const { AUDIT_ACTION } = require('../constants/pos');
const { toPaise } = require('../utils/money');

class InvoiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InvoiceError';
    this.code = code;
  }
}

const int = (v) => (Number.isSafeInteger(v) ? v : 0);

/** Seller snapshot (POS-INV-006) and whether the GST profile was complete at issue. */
function sellerSnapshot(store) {
  const s = store || {};
  const gstin = s.gstin ? String(s.gstin).toUpperCase() : null;
  const address = Array.isArray(s.addressLines) && s.addressLines.length
    ? [...s.addressLines, [s.city, s.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ')
    : (s.address || null);
  const seller = {
    legalName: s.legalName || null,
    tradeName: s.tradeName || s.name || null,
    gstin,
    stateCode: s.stateCode || (gstin ? gstin.slice(0, 2) : null),
    address,
    gstScheme: s.gstScheme || 'regular',
    aatoBand: s.aatoBand || 'le5cr',
    invoiceFooter: s.invoiceFooter || null,
    returnPolicyDays: Number.isInteger(s.returnPolicyDays) ? s.returnPolicyDays : null,
    phone: s.phone || null,
  };
  const incomplete = seller.gstScheme === 'unregistered'
    ? !seller.legalName
    : !(seller.legalName && seller.gstin && seller.stateCode);
  return { seller, incomplete };
}

/**
 * The Invoice document (without number) for a scan-and-go order priced by the
 * tax engine (WP-04). Pure.
 * @returns {Object|null} null when the order has no taxQuote (priced before WP-04)
 */
function buildScanGoInvoice({ order, store, issuedAt }) {
  const q = order && order.taxQuote;
  if (!q || !q.totals) return null;
  const t = q.totals;
  const lines = (order.items || []).map((it, i) => {
    if (!Number.isSafeInteger(it.lineTotalPaise) || !Number.isSafeInteger(it.taxablePaise)) {
      throw new InvoiceError('TAX_LINE_MISSING', `order ${order._id}: line ${i + 1} has no tax split`);
    }
    return {
      lineNo: i + 1,
      barcode: it.barcode,
      sku: it.sku,
      name: it.name,
      hsn: it.hsn,
      uom: 'PCS',
      size: it.size,
      color: it.color,
      qty: it.quantity,
      mrpPaise: it.mrp == null ? null : toPaise(Number(it.mrp)),
      unitPricePaise: toPaise(Number(it.price)),
      lineDiscountPaise: 0,
      billDiscountSharePaise: int(it.discountPaise),
      lineTotalPaise: it.lineTotalPaise,
      taxRuleCode: it.taxRuleCode,
      ratePercent: it.ratePercent || 0,
      cessPercent: it.cessPercent || 0,
      taxablePaise: it.taxablePaise,
      cgstPaise: int(it.cgstPaise),
      sgstPaise: int(it.sgstPaise),
      igstPaise: int(it.igstPaise),
      cessPaise: int(it.cessPaise),
    };
  });
  if (lines.length === 0) throw new InvoiceError('INVALID_INPUT', `order ${order._id} has no lines`);
  const sumLines = lines.reduce((a, l) => a + l.lineTotalPaise, 0);
  if (sumLines + int(t.roundOffPaise) !== t.grandTotalPaise) {
    throw new InvoiceError('TAX_TOTALS_MISMATCH', `order ${order._id}: lines ${sumLines} + round-off ≠ grand total ${t.grandTotalPaise}`);
  }

  const { seller, incomplete } = sellerSnapshot(store);
  return {
    clientId: `scan_go:${order._id}`,
    storeId: order.storeId,
    deviceId: null,
    channel: 'scan_go',
    orderId: order._id,
    docType: q.docType === 'BOS' ? 'BOS' : 'INV',
    fy: seriesService.fyOf(issuedAt),
    issuedAt,
    seller,
    sellerProfileIncomplete: incomplete,
    placeOfSupplyStateCode: q.placeOfSupplyStateCode || seller.stateCode || null,
    supplyType: 'B2C',
    heading: q.heading || null,
    lines,
    billDiscount: int(t.billDiscountPaise) > 0 ? { type: 'amount', value: t.billDiscountPaise } : undefined,
    totals: {
      grossPaise: int(t.grossPaise),
      discountPaise: int(t.discountPaise),
      taxablePaise: int(t.taxablePaise),
      cgstPaise: int(t.cgstPaise),
      sgstPaise: int(t.sgstPaise),
      igstPaise: int(t.igstPaise),
      cessPaise: int(t.cessPaise),
      taxPaise: int(t.taxPaise),
      roundOffPaise: int(t.roundOffPaise),
      grandTotalPaise: t.grandTotalPaise,
      paidPaise: t.grandTotalPaise,
      balanceDuePaise: 0,
    },
    taxSummary: q.taxSummary || [],
    paymentSummary: [{ method: 'razorpay', amountPaise: t.grandTotalPaise, ref: order.razorpayPaymentId || undefined }],
    taxEngineVersion: q.version,
    taxWarnings: q.warnings || [],
  };
}

/**
 * Issues (or returns) the invoice of a scan-and-go order.
 * @param {*} orderId
 * @param {{now?: Date, txOptions?: Object}} [opts]
 * @returns {Promise<{invoice: Object|null, created: boolean, skipped?: string}>}
 */
async function issueForOrder(orderId, { now = new Date(), txOptions } = {}) {
  // Fast path and inputs, read before the transaction. The order's priced
  // lines, quote and createdAt never change after it is written; the store is
  // read once for the seller snapshot.
  const already = await Invoice.findOne({ orderId }).lean();
  if (already) return { invoice: already, created: false };
  const order = await Order.findById(orderId).lean();
  if (!order) throw new InvoiceError('NOT_FOUND', `order ${orderId} not found`);
  if (!order.taxQuote) return { invoice: null, created: false, skipped: 'NO_TAX_QUOTE' };
  const store = await Store.findById(order.storeId).lean();
  const doc = buildScanGoInvoice({ order, store, issuedAt: order.createdAt ? new Date(order.createdAt) : now });

  return withTransaction(async (session) => {
    // The series $inc is the FIRST operation: the transaction's snapshot is
    // taken here, under the counter's write lock, so every read below sees
    // the previous bill's commit (audit chain included). Reading first would
    // give a stale snapshot and a write conflict on the counter for nearly
    // every bill under load.
    const { number } = await seriesService.allocate(session, {
      storeId: order.storeId, deviceId: null, docType: doc.docType, fy: doc.fy, prefix: seriesService.SCAN_GO_PREFIX,
    });
    const existing = await Invoice.findOne({ orderId }).session(session).lean();
    if (existing) throw abortWith({ invoice: existing, created: false }); // rolls the $inc back

    let inv;
    try {
      [inv] = await Invoice.create([{ ...doc, number }], { session });
    } catch (err) {
      // A concurrent call issued it first (unique orderId / clientId): rerun
      // the unit of work, which then finds that invoice and aborts.
      if (err && err.code === 11000) throw markTransient(err);
      throw err;
    }
    await Order.updateOne({ _id: order._id }, { $set: { invoiceId: inv._id, invoiceNumber: number } }, { session });
    await auditService.record({
      storeId: order.storeId,
      action: AUDIT_ACTION.INVOICE_ISSUED,
      refType: 'Invoice',
      refId: inv._id,
      data: { number, channel: 'scan_go', orderId: String(order._id), grandTotalPaise: doc.totals.grandTotalPaise },
    }, { session });
    return { invoice: inv.toObject(), created: true };
  }, txOptions);
}

/**
 * How long a caller keeps retrying a contended series counter. A customer
 * waiting on the payment screen gets a short budget: if it runs out, the order
 * still succeeds without its number and the webhook / reconcile path (which
 * nobody waits on) issues it with the long budget.
 */
const INVOICE_RETRY_MS = Object.freeze({ customer: 8_000, background: 60_000 });

/**
 * issueForOrder for callers that must not fail because of the invoice (the
 * customer has paid and has an order): logs and returns null on error. A
 * missed invoice is issued by the next caller for the same order (webhook,
 * client retry, reconcile job).
 */
async function ensureInvoiceForOrder(orderId, { maxMs = INVOICE_RETRY_MS.background } = {}) {
  // No database connection (unit tests with mocked models, or a dropped
  // connection): nothing can be issued now; the next caller will.
  if (mongoose.connection.readyState !== 1) {
    logger.warn(`[invoice] order ${orderId}: database not connected, invoice deferred`);
    return null;
  }
  try {
    const res = await issueForOrder(orderId, { txOptions: { maxMs } });
    if (res.skipped) logger.info(`[invoice] order ${orderId}: no invoice (${res.skipped})`);
    return res.invoice;
  } catch (err) {
    logger.error(`[invoice] order ${orderId}: invoice not issued: ${err.message}`);
    return null;
  }
}

module.exports = {
  INVOICE_RETRY_MS,
  InvoiceError,
  sellerSnapshot,
  buildScanGoInvoice,
  issueForOrder,
  ensureInvoiceForOrder,
};
