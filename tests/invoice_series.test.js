'use strict';

/**
 * WP-06 unit tests (no database): number format and FY, series summary and
 * gaps, the invoice update rules, scan-and-go invoice mapping, and the
 * withTransaction retry loop. The database behaviour (atomic allocation,
 * rollback, immutability against MongoDB) is in tests/integration/.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const seriesService = require('../src/services/seriesService');
const invoiceService = require('../src/services/invoiceService');
const Invoice = require('../src/models/Invoice');
const { withTransaction, markTransient, abortWith } = require('../src/db/transaction');
const { istMidnightUtc } = require('../src/utils/time');

describe('number format and financial year', () => {
  it('formats <prefix><letter>/<fy>/<6 digits>, at most 16 characters', () => {
    expect(seriesService.formatNumber('W', 'INV', '2627', 123)).toBe('WI/2627/000123');
    expect(seriesService.formatNumber('C99', 'BOS', '2627', 999999)).toBe('C99B/2627/999999');
    expect(seriesService.formatNumber('C1', 'CN', '2627', 1)).toBe('C1R/2627/000001');
    expect(seriesService.formatNumber('C99', 'INV', '2627', 1)).toHaveLength(16);
  });

  it('refuses a full series, a bad prefix, doc type or sequence', () => {
    expect(() => seriesService.formatNumber('W', 'INV', '2627', 1_000_000)).toThrow(expect.objectContaining({ code: 'SERIES_EXHAUSTED' }));
    expect(() => seriesService.formatNumber('w', 'INV', '2627', 1)).toThrow(/prefix/);
    expect(() => seriesService.formatNumber('W', 'XYZ', '2627', 1)).toThrow(/docType/);
    expect(() => seriesService.formatNumber('W', 'INV', '2627', 0)).toThrow(/sequence/);
  });

  it('parses its own format back', () => {
    expect(seriesService.parseNumber('C12I/2627/000045')).toEqual({ prefix: 'C12', docType: 'INV', fy: '2627', seq: 45, series: 'C12I/2627' });
    expect(seriesService.parseNumber('INV-1')).toBeNull();
  });

  it('a new FY starts at midnight IST on 1 April (POS-INV-009)', () => {
    const april1 = istMidnightUtc('2027-04-01');
    expect(seriesService.fyOf(new Date(april1.getTime() - 1))).toBe('2627');
    expect(seriesService.fyOf(april1)).toBe('2728');
    expect(seriesService.fyOf(new Date('2026-12-12T10:00:00Z'))).toBe('2627');
  });
});

describe('documents-issued summary and gap report (05 §2.5, POS-INV-011)', () => {
  it('per series: first, last, totals, cancelled numbers and missing ranges', () => {
    const inv = (number, status = 'issued') => ({ number, status });
    const report = seriesService.summarise([
      inv('WI/2627/000001'), inv('WI/2627/000002', 'cancelled'), inv('WI/2627/000005'), inv('WI/2627/000006'), inv('WI/2627/000009'),
      inv('C1I/2627/000001'), inv('junk'),
    ]);
    expect(report).toEqual([
      expect.objectContaining({ series: 'C1I/2627', total: 1, net: 1, missing: [] }),
      expect.objectContaining({
        series: 'WI/2627', first: 'WI/2627/000001', last: 'WI/2627/000009', total: 5, cancelled: 1, net: 4,
        cancelledNumbers: ['WI/2627/000002'],
        missing: [
          { from: 'WI/2627/000003', to: 'WI/2627/000004', count: 2 },
          { from: 'WI/2627/000007', to: 'WI/2627/000008', count: 2 },
        ],
      }),
    ]);
  });

  it('seriesReport queries the period and summarises', async () => {
    const lean = jest.fn().mockResolvedValue([{ number: 'WI/2627/000001', status: 'issued' }]);
    const select = jest.fn(() => ({ lean }));
    const find = jest.fn(() => ({ select }));
    const from = new Date('2026-12-01'); const to = new Date('2027-01-01');
    const r = await seriesService.seriesReport({ Invoice: { find }, storeId: 's1', from, to });
    expect(find).toHaveBeenCalledWith({ storeId: 's1', issuedAt: { $gte: from, $lt: to } });
    expect(r[0].total).toBe(1);
  });
});

describe('invoice update rules (POS-INV-007)', () => {
  const ok = [
    { $set: { status: 'cancelled', 'cancel.at': new Date(), 'cancel.reason': 'x', 'cancel.by': 'u', 'cancel.approvedBy': 'm' } },
    { $set: { cancel: { at: new Date() }, status: 'cancelled' } },
    { $inc: { printCount: 1 } },
    { $inc: { 'lines.0.returnedQty': 2, 'lines.$.returnedQty': 1, 'lines.$[].returnedQty': 1 } },
    { $set: { pdfKey: 'k', syncedAt: new Date(), updatedAt: new Date() } },
  ];
  const bad = [
    { $set: { status: 'issued' } },
    { $set: { 'cancel.reason': 'rewrite the reason later' } },
    { $set: { cancel: null } },
    { $set: { 'totals.grandTotalPaise': 1 } },
    { $set: { lines: [] } },
    { $set: { 'lines.0.qty': 9 } },
    { $inc: { 'lines.0.qty': 1 } },
    { $inc: { printCount: -1 } },
    { $inc: { printCount: 0.5 } },
    { $unset: { seller: 1 } },
    { $push: { lines: {} } },
    { $setOnInsert: { number: 'X' } },
    { number: 'X' },
    [{ $set: { number: 'X' } }],
    null,
  ];
  it.each(ok.map((u) => [JSON.stringify(u), u]))('allows %s', (_s, u) => {
    expect(() => Invoice.assertAllowedInvoiceUpdate(u)).not.toThrow();
  });
  it('reports whether the update is a cancel', () => {
    expect(Invoice.assertAllowedInvoiceUpdate({ $set: { status: 'cancelled' } })).toEqual({ cancels: true });
    expect(Invoice.assertAllowedInvoiceUpdate({ $inc: { printCount: 1 } })).toEqual({ cancels: false });
  });
  it.each(bad.map((u) => [JSON.stringify(u), u]))('refuses %s', (_s, u) => {
    expect(() => Invoice.assertAllowedInvoiceUpdate(u)).toThrow(Invoice.InvoiceImmutableError);
  });
});

describe('scan-and-go invoice mapping', () => {
  const store = {
    name: 'Style Studio', legalName: 'Style Studio LLP', gstin: '27aapfu0939f1zv', addressLines: ['12 MG Road'], city: 'Pune', pincode: '411001',
    gstScheme: 'regular', aatoBand: 'le5cr', invoiceFooter: 'Thank you', returnPolicyDays: 14, phone: '+91 20 4000 1234',
  };
  const order = {
    _id: 'o1', storeId: 's1', razorpayPaymentId: 'pay_1',
    items: [
      { barcode: 'A', name: 'Shirt', price: 999, mrp: 1299, quantity: 1, hsn: '6205', size: 'M', color: 'Navy', taxRuleCode: 'APPAREL_SLAB_2500',
        ratePercent: 5, discountPaise: 100, lineTotalPaise: 99800, taxablePaise: 95048, cgstPaise: 2376, sgstPaise: 2376, igstPaise: 0, cessPaise: 0 },
    ],
    taxQuote: {
      version: '1.0.0', docType: 'INV', heading: null, placeOfSupplyStateCode: '27', warnings: ['X'], taxSummary: [{ ratePercent: 5 }],
      totals: { grossPaise: 99900, discountPaise: 100, billDiscountPaise: 100, taxablePaise: 95048, cgstPaise: 2376, sgstPaise: 2376, igstPaise: 0,
        cessPaise: 0, taxPaise: 4752, roundOffPaise: 0, grandTotalPaise: 99800 },
    },
  };
  const issuedAt = new Date('2026-12-12T10:00:00Z');

  it('maps lines, totals, seller snapshot, payment and quote', () => {
    const doc = invoiceService.buildScanGoInvoice({ order, store, issuedAt });
    expect(doc).toEqual(expect.objectContaining({
      clientId: 'scan_go:o1', channel: 'scan_go', deviceId: null, docType: 'INV', fy: '2627', issuedAt, supplyType: 'B2C',
      placeOfSupplyStateCode: '27', sellerProfileIncomplete: false, taxEngineVersion: '1.0.0', taxWarnings: ['X'],
      billDiscount: { type: 'amount', value: 100 },
      paymentSummary: [{ method: 'razorpay', amountPaise: 99800, ref: 'pay_1' }],
    }));
    expect(doc.seller).toEqual({
      legalName: 'Style Studio LLP', tradeName: 'Style Studio', gstin: '27AAPFU0939F1ZV', stateCode: '27',
      address: '12 MG Road, Pune 411001', gstScheme: 'regular', aatoBand: 'le5cr', invoiceFooter: 'Thank you',
      returnPolicyDays: 14, phone: '+91 20 4000 1234',
    });
    expect(doc.lines[0]).toEqual(expect.objectContaining({
      lineNo: 1, qty: 1, mrpPaise: 129900, unitPricePaise: 99900, billDiscountSharePaise: 100, lineDiscountPaise: 0,
      lineTotalPaise: 99800, taxablePaise: 95048, hsn: '6205', uom: 'PCS',
    }));
    expect(doc.totals).toEqual(expect.objectContaining({ grandTotalPaise: 99800, paidPaise: 99800, balanceDuePaise: 0, taxPaise: 4752 }));
  });

  it('BOS when the quote is a bill of supply; no billDiscount without a discount', () => {
    const q = { ...order.taxQuote, docType: 'BOS', heading: 'composition…', totals: { ...order.taxQuote.totals, billDiscountPaise: 0 } };
    const doc = invoiceService.buildScanGoInvoice({ order: { ...order, taxQuote: q }, store, issuedAt });
    expect(doc).toEqual(expect.objectContaining({ docType: 'BOS', heading: 'composition…' }));
    expect(doc.billDiscount).toBeUndefined();
  });

  it('null for an order priced before WP-04; refuses lines without a tax split or totals that disagree', () => {
    expect(invoiceService.buildScanGoInvoice({ order: { ...order, taxQuote: null }, store, issuedAt })).toBeNull();
    const noSplit = { ...order, items: [{ ...order.items[0], taxablePaise: undefined }] };
    expect(() => invoiceService.buildScanGoInvoice({ order: noSplit, store, issuedAt })).toThrow(expect.objectContaining({ code: 'TAX_LINE_MISSING' }));
    const off = { ...order, taxQuote: { ...order.taxQuote, totals: { ...order.taxQuote.totals, grandTotalPaise: 1 } } };
    expect(() => invoiceService.buildScanGoInvoice({ order: off, store, issuedAt })).toThrow(expect.objectContaining({ code: 'TAX_TOTALS_MISMATCH' }));
    expect(() => invoiceService.buildScanGoInvoice({ order: { ...order, items: [] }, store, issuedAt })).toThrow(/no lines/);
  });

  it('seller profile completeness depends on the scheme', () => {
    expect(invoiceService.sellerSnapshot({ name: 'X' }).incomplete).toBe(true);
    expect(invoiceService.sellerSnapshot({ legalName: 'L', gstScheme: 'unregistered' }).incomplete).toBe(false);
    expect(invoiceService.sellerSnapshot({ legalName: 'L', gstin: '27AAPFU0939F1ZV' })).toEqual(expect.objectContaining({ incomplete: false }));
    expect(invoiceService.sellerSnapshot({ name: 'X', address: 'Old address' }).seller.address).toBe('Old address');
  });

  it('ensureInvoiceForOrder defers without a database connection', async () => {
    expect(await invoiceService.ensureInvoiceForOrder('o1')).toBeNull();
  });
});

describe('withTransaction', () => {
  function fakeConnection({ commitErrors = [] } = {}) {
    const calls = { start: 0, abort: 0, commit: 0, end: 0 };
    let inTx = false;
    const session = {
      startTransaction: () => { calls.start += 1; inTx = true; },
      inTransaction: () => inTx,
      abortTransaction: async () => { calls.abort += 1; inTx = false; },
      commitTransaction: async () => {
        calls.commit += 1;
        const e = commitErrors.shift();
        if (e) throw e;
        inTx = false;
      },
      endSession: async () => { calls.end += 1; },
    };
    return { connection: { startSession: async () => session }, calls };
  }
  const labelled = (label, msg = label) => {
    const e = new Error(msg);
    e.hasErrorLabel = (l) => l === label;
    return e;
  };

  it('reruns the unit of work on a transient error, then commits', async () => {
    const { connection, calls } = fakeConnection();
    let n = 0;
    const r = await withTransaction(async () => { n += 1; if (n < 3) throw labelled('TransientTransactionError'); return 'done'; }, { connection });
    expect(r).toBe('done');
    expect(calls).toEqual({ start: 3, abort: 2, commit: 1, end: 1 });
  });

  it('retries only the commit when its result is unknown', async () => {
    const { connection, calls } = fakeConnection({ commitErrors: [labelled('UnknownTransactionCommitResult')] });
    let n = 0;
    await withTransaction(async () => { n += 1; }, { connection });
    expect(n).toBe(1);
    expect(calls.commit).toBe(2);
  });

  it('a transient commit error reruns the unit of work', async () => {
    const { connection, calls } = fakeConnection({ commitErrors: [labelled('TransientTransactionError')] });
    let n = 0;
    await withTransaction(async () => { n += 1; }, { connection });
    expect(n).toBe(2);
    expect(calls.start).toBe(2);
  });

  it('a non-transient error aborts and is thrown; the session always ends', async () => {
    const { connection, calls } = fakeConnection();
    await expect(withTransaction(async () => { throw new Error('boom'); }, { connection })).rejects.toThrow('boom');
    expect(calls).toEqual({ start: 1, abort: 1, commit: 0, end: 1 });
  });

  it('stops retrying after maxMs', async () => {
    const { connection } = fakeConnection();
    await expect(withTransaction(async () => { throw labelled('TransientTransactionError', 'still conflicting'); }, { connection, maxMs: 30 }))
      .rejects.toThrow('still conflicting');
  });

  it('abortWith aborts (nothing committed) and returns the result', async () => {
    const { connection, calls } = fakeConnection();
    expect(await withTransaction(async () => { throw abortWith({ found: 1 }); }, { connection })).toEqual({ found: 1 });
    expect(calls).toEqual({ start: 1, abort: 1, commit: 0, end: 1 });
  });

  it('markTransient labels driver errors and plain errors', () => {
    const plain = markTransient(new Error('E11000'));
    expect(plain.hasErrorLabel('TransientTransactionError')).toBe(true);
    const driver = { addErrorLabel: jest.fn() };
    markTransient(driver);
    expect(driver.addErrorLabel).toHaveBeenCalledWith('TransientTransactionError');
  });
});
