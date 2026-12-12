'use strict';

/**
 * WP-06: every scan-and-go order gets exactly one invoice (series W…), the
 * number is taken in the same transaction as the insert, and an issued invoice
 * has no update path (POS-INV-001/002/003/004/006/007/011).
 * Real MongoDB replica set (in memory).
 */

jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mongoose = require('mongoose');
const Invoice = require('../../src/models/Invoice');
const DocumentSeries = require('../../src/models/DocumentSeries');
const Order = require('../../src/models/Order');
const Store = require('../../src/models/Store');
const AuditEvent = require('../../src/models/AuditEvent');
const invoiceService = require('../../src/services/invoiceService');
const auditService = require('../../src/services/auditService');
const seriesService = require('../../src/services/seriesService');
const { computeBill } = require('../../src/services/taxEngine');
const { RULES } = require('../../src/scripts/migrations/003_seed_tax_rules');
const { gstinCheckChar } = require('../../src/utils/gstin');
const { startReplSet, stopReplSet, clear } = require('./helpers/replset');

const MODELS = [Invoice, DocumentSeries, Order, Store, AuditEvent];
const GSTIN = `27AAPFU0939F1Z${gstinCheckChar('27AAPFU0939F1Z')}`;
const FY = seriesService.fyOf(new Date());
// Store.location defaults to { type: 'Point' } with no coordinates, which the
// 2dsphere index refuses; give test stores a position (bug reported separately).
const AT = { location: { type: 'Point', coordinates: [73.85, 18.52] } };
const rule = (code) => RULES.find((r) => r.code === code && !r.effectiveTo);

let store;

beforeAll(() => startReplSet(MODELS));
afterAll(() => stopReplSet());
beforeEach(async () => {
  jest.restoreAllMocks();
  await clear(MODELS);
  store = await Store.create({
    ...AT, name: 'Style Studio', legalName: 'Style Studio LLP', gstin: GSTIN, addressLines: ['12 MG Road'], city: 'Pune', pincode: '411001', phone: '020-4000 1234',
  });
});

/** An order as WP-04 writes it: per-line tax on items, the engine quote on taxQuote. */
async function makeOrder({ scheme = 'regular', lines = [{ barcode: 'SHIRT', price: 999, qty: 1, code: 'APPAREL_SLAB_2500' }], storeId = store._id } = {}) {
  const bill = computeBill({
    scheme,
    storeStateCode: '27',
    roundOff: 'none',
    lines: lines.map((l) => ({ key: l.barcode, qty: l.qty, unitPricePaise: Math.round(l.price * 100), mrpPaise: null, rule: rule(l.code) })),
  });
  const t = bill.totals;
  const items = lines.map((l, i) => {
    const b = bill.lines[i];
    return {
      barcode: l.barcode, name: l.barcode, price: l.price, mrp: l.price, quantity: l.qty, hsn: '6205',
      taxRuleCode: b.ruleCode, ratePercent: b.ratePercent, cessPercent: 0, discountPaise: 0,
      lineTotalPaise: b.lineTotalPaise, taxablePaise: b.taxablePaise, cgstPaise: b.cgstPaise, sgstPaise: b.sgstPaise,
      igstPaise: b.igstPaise, cessPaise: b.cessPaise, taxPaise: b.taxPaise,
    };
  });
  return Order.create({
    user: new mongoose.Types.ObjectId(),
    storeId,
    items,
    total: (t.grandTotalPaise - t.taxPaise) / 100,
    tax: t.taxPaise / 100,
    grandTotal: t.grandTotalPaise / 100,
    razorpayOrderId: `rzp_${new mongoose.Types.ObjectId()}`,
    razorpayPaymentId: 'pay_x',
    paymentStatus: 'success',
    taxQuote: {
      version: bill.version, scheme, docType: bill.docType, heading: bill.heading, interState: false,
      placeOfSupplyStateCode: '27', roundOff: 'none', totals: t, taxSummary: bill.taxSummary, warnings: bill.warnings,
    },
  });
}

describe('issueForOrder', () => {
  it('issues WI/<fy>/000001 with the seller snapshot, links the order, writes an audit event', async () => {
    const order = await makeOrder();
    const { invoice, created } = await invoiceService.issueForOrder(order._id);
    expect(created).toBe(true);
    expect(invoice).toEqual(expect.objectContaining({
      number: `WI/${FY}/000001`, docType: 'INV', channel: 'scan_go', status: 'issued', clientId: `scan_go:${order._id}`,
      sellerProfileIncomplete: false, placeOfSupplyStateCode: '27',
    }));
    expect(invoice.seller).toEqual(expect.objectContaining({ legalName: 'Style Studio LLP', gstin: GSTIN, stateCode: '27', address: '12 MG Road, Pune 411001', returnPolicyDays: 7, phone: '020-4000 1234' }));
    expect(invoice.lines[0]).toEqual(expect.objectContaining({ lineNo: 1, qty: 1, unitPricePaise: 99900, lineTotalPaise: 99900, taxablePaise: 95143, cgstPaise: 2378, sgstPaise: 2379, hsn: '6205' }));
    expect(invoice.totals).toEqual(expect.objectContaining({ grandTotalPaise: 99900, paidPaise: 99900, taxPaise: 4757 }));

    const linked = await Order.findById(order._id).lean();
    expect(String(linked.invoiceId)).toBe(String(invoice._id));
    expect(linked.invoiceNumber).toBe(`WI/${FY}/000001`);

    const events = await AuditEvent.find({ storeId: store._id }).lean();
    expect(events).toEqual([expect.objectContaining({ action: 'invoice.issued', refType: 'Invoice', seq: 1 })]);
    expect((await auditService.verifyChain(store._id)).ok).toBe(true);
  });

  it('later store edits do not change an issued invoice (POS-INV-006)', async () => {
    const order = await makeOrder();
    await invoiceService.issueForOrder(order._id);
    await Store.updateOne({ _id: store._id }, { $set: { legalName: 'Renamed Pvt Ltd' } });
    const inv = await Invoice.findOne({ orderId: order._id }).lean();
    expect(inv.seller.legalName).toBe('Style Studio LLP');
  });

  it('is idempotent: 20 parallel calls for one order give one invoice and one number', async () => {
    const order = await makeOrder();
    const results = await Promise.all(Array.from({ length: 20 }, () => invoiceService.issueForOrder(order._id)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.invoice.number))).toEqual(new Set([`WI/${FY}/000001`]));
    expect(await Invoice.countDocuments({})).toBe(1);
    expect((await DocumentSeries.findOne({}).lean()).next).toBe(1);
    expect(await AuditEvent.countDocuments({})).toBe(1);
  });

  it('200 orders issued in parallel: 200 invoices, numbers 1..200, no gap, no duplicate', async () => {
    const orders = [];
    for (let i = 0; i < 200; i += 1) orders.push(await makeOrder());
    const results = await Promise.all(orders.map((o) => invoiceService.issueForOrder(o._id)));
    const seqs = results.map((r) => seriesService.parseNumber(r.invoice.number).seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    const report = await seriesService.seriesReport({ Invoice, storeId: store._id, from: new Date(0), to: new Date(Date.now() + 60_000) });
    expect(report).toEqual([expect.objectContaining({ series: `WI/${FY}`, total: 200, net: 200, cancelled: 0, missing: [] })]);
    expect((await auditService.verifyChain(store._id))).toEqual(expect.objectContaining({ ok: true, count: 200 }));
  });

  it('a failure inside the transaction leaves no invoice and burns no number', async () => {
    const order = await makeOrder();
    jest.spyOn(auditService, 'record').mockRejectedValueOnce(new Error('audit store down'));
    await expect(invoiceService.issueForOrder(order._id)).rejects.toThrow('audit store down');
    expect(await Invoice.countDocuments({})).toBe(0);
    expect((await Order.findById(order._id).lean()).invoiceId).toBeNull();

    const { invoice } = await invoiceService.issueForOrder(order._id);
    expect(invoice.number).toBe(`WI/${FY}/000001`);
  });

  it('composition store → bill of supply series WB, heading, no tax', async () => {
    const order = await makeOrder({ scheme: 'composition' });
    const { invoice } = await invoiceService.issueForOrder(order._id);
    expect(invoice).toEqual(expect.objectContaining({ number: `WB/${FY}/000001`, docType: 'BOS', heading: expect.stringContaining('composition taxable person') }));
    expect(invoice.totals.taxPaise).toBe(0);
  });

  it('an order priced before WP-04 (no taxQuote) gets no invoice', async () => {
    const order = await Order.create({
      user: new mongoose.Types.ObjectId(), storeId: store._id, items: [{ barcode: 'X', name: 'X', price: 100, quantity: 1 }],
      total: 100, tax: 18, grandTotal: 118,
    });
    expect(await invoiceService.issueForOrder(order._id)).toEqual({ invoice: null, created: false, skipped: 'NO_TAX_QUOTE' });
    expect(await DocumentSeries.countDocuments({})).toBe(0);
  });

  it('a store without a GST profile still gets the invoice, flagged sellerProfileIncomplete', async () => {
    const bare = await Store.create({ ...AT, name: 'Bare Store' });
    const order = await makeOrder({ storeId: bare._id });
    const { invoice } = await invoiceService.issueForOrder(order._id);
    expect(invoice).toEqual(expect.objectContaining({ sellerProfileIncomplete: true, number: `WI/${FY}/000001` }));
    expect(invoice.seller.tradeName).toBe('Bare Store');
  });

  it('a store phone is optional; a malformed one is refused', async () => {
    const plain = await Store.create({ ...AT, name: 'No Phone', legalName: 'L', gstin: GSTIN });
    const order = await makeOrder({ storeId: plain._id });
    expect((await invoiceService.issueForOrder(order._id)).invoice.seller.phone).toBeNull();
    await expect(Store.create({ ...AT, name: 'Bad', phone: 'call me' })).rejects.toThrow(/phone/);
    expect((await Store.create({ ...AT, name: 'Empty', phone: '' })).phone).toBeUndefined();
  });

  it('customer budget: gives up within seconds while the counter is held; the background path issues it after', async () => {
    const order = await makeOrder();
    await DocumentSeries.create({ storeId: store._id, deviceId: null, docType: 'INV', fy: FY, prefix: 'W', next: 0 });
    const holder = await mongoose.startSession();
    holder.startTransaction();
    await DocumentSeries.updateOne({ storeId: store._id }, { $inc: { next: 1 } }, { session: holder }); // lock the counter
    const t0 = Date.now();
    expect(await invoiceService.ensureInvoiceForOrder(order._id, { maxMs: 400 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await Invoice.countDocuments({})).toBe(0);
    await holder.abortTransaction();
    await holder.endSession();
    const inv = await invoiceService.ensureInvoiceForOrder(order._id);
    expect(inv.number).toBe(`WI/${FY}/000001`);
    expect(invoiceService.INVOICE_RETRY_MS).toEqual({ customer: 8000, background: 60000 });
  });

  it('ensureInvoiceForOrder never throws', async () => {
    expect(await invoiceService.ensureInvoiceForOrder(new mongoose.Types.ObjectId())).toBeNull();
  });
});

describe('an issued invoice has no update path (POS-INV-007)', () => {
  let inv;
  beforeEach(async () => {
    const order = await makeOrder({ lines: [{ barcode: 'A', price: 500, qty: 2, code: 'GST_18' }] });
    inv = (await invoiceService.issueForOrder(order._id)).invoice;
  });

  const refused = [
    ['change a line', () => Invoice.updateOne({ _id: inv._id }, { $set: { 'lines.0.lineTotalPaise': 1 } })],
    ['change totals', () => Invoice.updateOne({ _id: inv._id }, { $set: { 'totals.grandTotalPaise': 1 } })],
    ['replace lines', () => Invoice.findOneAndUpdate({ _id: inv._id }, { lines: [] })],
    ['change the number', () => Invoice.updateMany({ storeId: store._id }, { $set: { number: 'X' } })],
    ['re-issue (status issued)', () => Invoice.updateOne({ _id: inv._id }, { $set: { status: 'issued' } })],
    ['push a line', () => Invoice.updateOne({ _id: inv._id }, { $push: { lines: { name: 'x' } } })],
    ['lower printCount', () => Invoice.updateOne({ _id: inv._id }, { $inc: { printCount: -1 } })],
    ['unset a field', () => Invoice.updateOne({ _id: inv._id }, { $unset: { seller: 1 } })],
    ['pipeline update', () => Invoice.updateOne({ _id: inv._id }, [{ $set: { number: 'X' } }])],
    ['upsert', () => Invoice.updateOne({ _id: new mongoose.Types.ObjectId() }, { $set: { pdfKey: 'k' } }, { upsert: true })],
    ['delete one', () => Invoice.deleteOne({ _id: inv._id })],
    ['delete many', () => Invoice.deleteMany({})],
    ['find and delete', () => Invoice.findOneAndDelete({ _id: inv._id })],
    ['replace', () => Invoice.replaceOne({ _id: inv._id }, { number: 'X' })],
    ['find and replace', () => Invoice.findOneAndReplace({ _id: inv._id }, { number: 'X' })],
    ['save() an edited document', async () => {
      const doc = await Invoice.findById(inv._id);
      doc.totals.grandTotalPaise = 1;
      return doc.save();
    }],
    ['document deleteOne()', async () => (await Invoice.findById(inv._id)).deleteOne()],
  ];

  it.each(refused)('refuses: %s', async (_name, write) => {
    await expect(write()).rejects.toThrow(/invoice:|Invoice/);
    const after = await Invoice.findById(inv._id).lean();
    expect(after.number).toBe(inv.number);
    expect(after.totals).toEqual(inv.totals);
    expect(after.lines.map((l) => l.lineTotalPaise)).toEqual(inv.lines.map((l) => l.lineTotalPaise));
  });

  it('only an ISSUED invoice can be cancelled: a second cancel changes nothing', async () => {
    const first = await Invoice.updateOne({ _id: inv._id }, { $set: { status: 'cancelled', 'cancel.at': new Date('2026-12-13T05:00:00Z'), 'cancel.reason': 'first' } });
    expect(first.modifiedCount).toBe(1);
    const again = await Invoice.updateOne({ _id: inv._id }, { $set: { status: 'cancelled', 'cancel.reason': 'second' } });
    expect(again.matchedCount).toBe(0);
    expect(await Invoice.findOneAndUpdate({ _id: inv._id }, { $set: { status: 'cancelled' } })).toBeNull();
    await expect(Invoice.updateOne({ _id: inv._id, status: 'cancelled' }, { $set: { status: 'cancelled' } })).rejects.toThrow(/only an issued invoice/);
    const after = await Invoice.findById(inv._id).lean();
    expect(after.cancel.reason).toBe('first');
  });

  it('10 concurrent cancels: exactly one takes effect', async () => {
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => Invoice.updateOne(
      { _id: inv._id }, { $set: { status: 'cancelled', 'cancel.reason': `r${i}` } },
    )));
    expect(res.reduce((n, r) => n + r.modifiedCount, 0)).toBe(1);
  });

  it('allows only the spec\'s changes: cancel once, print count, returned qty, pdfKey', async () => {
    await Invoice.updateOne({ _id: inv._id }, { $inc: { printCount: 1, 'lines.0.returnedQty': 1 } });
    await Invoice.updateOne({ _id: inv._id }, { $set: { pdfKey: 'r2/x.pdf' } });
    await Invoice.updateOne({ _id: inv._id }, { $set: { status: 'cancelled', 'cancel.at': new Date(), 'cancel.reason': 'test' } });
    const after = await Invoice.findById(inv._id).lean();
    expect(after).toEqual(expect.objectContaining({ printCount: 1, pdfKey: 'r2/x.pdf', status: 'cancelled', number: inv.number }));
    expect(after.lines[0].returnedQty).toBe(1);
    const report = seriesService.summarise([after]);
    expect(report[0]).toEqual(expect.objectContaining({ cancelled: 1, net: 0, cancelledNumbers: [inv.number] }));
  });
});
