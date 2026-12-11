'use strict';

/**
 * WP-04: scan-and-go is priced through the GST engine.
 * The shopper pays the shelf price (tax-inclusive, POS-TAX-001); GST is split
 * out per line and stored on the PendingPayment and the Order; nothing is
 * added on top. Also: Product / Store fields, GSTIN check, the tax-rule cache,
 * and migrations 001 / 002.
 */

const mockDb = { products: new Map(), pending: new Map(), orders: [], store: null };
const mockRzpCreate = jest.fn();
const mockValidateDiscount = jest.fn();
const mockTaxRuleFind = jest.fn();

jest.mock('../src/models/Product', () => {
  const actual = jest.requireActual('../src/models/Product');
  return {
    schema: actual.schema,
    Real: actual,
    findOne: jest.fn(async (filter) => {
      const p = mockDb.products.get(filter.barcode);
      return p && p.storeId === filter.storeId && p.isAvailable !== false ? { ...p } : null;
    }),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      const p = mockDb.products.get(filter.barcode);
      if (!p || p.stock < filter.stock.$gte) return null;
      p.stock += update.$inc.stock;
      return { ...p };
    }),
    findByIdAndUpdate: jest.fn(),
  };
});
jest.mock('../src/models/PendingPayment', () => ({
  create: jest.fn(async (doc) => { mockDb.pending.set(doc.razorpayOrderId, { status: 'pending', ...doc }); return doc; }),
  findOneAndUpdate: jest.fn(async ({ razorpayOrderId }) => {
    const p = mockDb.pending.get(razorpayOrderId);
    if (!p || !['pending', undefined].includes(p.status)) return null;
    p.status = 'consumed';
    return { ...p };
  }),
}));
jest.mock('../src/models/Order', () => jest.fn().mockImplementation(function (data) {
  Object.assign(this, data, { _id: `order-${mockDb.orders.length + 1}` });
  this.save = jest.fn(async () => { mockDb.orders.push(this); });
}));
jest.mock('../src/models/Store', () => {
  const actual = jest.requireActual('../src/models/Store');
  return { Real: actual, findById: jest.fn(async () => mockDb.store) };
});
jest.mock('../src/models/TaxRule', () => ({ find: (...a) => mockTaxRuleFind(...a) }));
jest.mock('../src/models/CartCheckEvent', () => ({ findOneAndUpdate: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/models/User', () => ({}));
jest.mock('../src/services/notificationService', () => ({ sendNewOrderToStaff: jest.fn().mockResolvedValue() }));
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/services/discountService', () => ({ validateDiscountCode: mockValidateDiscount }));
jest.mock('razorpay', () => jest.fn().mockImplementation(() => ({ orders: { create: mockRzpCreate } })));

process.env.RAZORPAY_KEY_ID = 'rzp_test_unit';
const { RULES } = require('../src/scripts/migrations/003_seed_tax_rules');
const { createRazorpayOrderFromCart } = require('../src/services/razorpayService');
const { createOrder } = require('../src/services/orderService');
const { storeTaxProfile } = require('../src/services/cartQuoteService');
const taxRuleRepo = require('../src/services/taxRuleRepo');
const { isValidGstin, gstinCheckChar } = require('../src/utils/gstin');
const ProductMock = require('../src/models/Product');
const StoreMock = require('../src/models/Store');
const { createModel } = require('./helpers/memoryModel');
const m001 = require('../src/scripts/migrations/001_store_gst_profile');
const m002 = require('../src/scripts/migrations/002_product_paise_and_tax');

const STORE = 'store-A';
const GSTIN_MH = `27AAPFU0939F1Z${gstinCheckChar('27AAPFU0939F1Z')}`; // valid checksum, state 27
let seq = 0;

function seedRules() {
  mockTaxRuleFind.mockImplementation((f) => ({
    lean: async () => RULES.filter((r) => f.code.$in.includes(r.code)).map((r) => ({ ...r })),
  }));
}

function product(barcode, over = {}) {
  mockDb.products.set(barcode, { barcode, storeId: STORE, name: barcode, stock: 10, isAvailable: true, ...over });
}

beforeEach(() => {
  jest.clearAllMocks();
  taxRuleRepo.clearCache();
  seedRules();
  mockDb.products.clear(); mockDb.pending.clear(); mockDb.orders.length = 0;
  mockDb.store = { name: 'Style Studio', storeCode: 'S01' };
  mockRzpCreate.mockImplementation(async ({ amount, currency }) => ({ id: `rzp_${++seq}`, amount, currency }));
  product('SHIRT', { name: 'Slim Shirt', price: 999, mrp: 1299, taxRuleCode: 'APPAREL_SLAB_2500', hsn: '6205' });
  product('JACKET', { name: 'Leather Jacket', price: 2999, mrp: 2999, taxRuleCode: 'APPAREL_SLAB_2500' });
  product('BELT', { name: 'Belt', price: 499, mrp: 0, taxRuleCode: 'GST_18' });
});

const checkout = (items, discountCode = null) => createRazorpayOrderFromCart({ userId: 'u1', storeId: STORE, items, discountCode });
const pendingOf = async (items, code) => mockDb.pending.get((await checkout(items, code)).id);

describe('the shopper pays the shelf price; GST is inside it', () => {
  it('₹999 shirt: Razorpay charges 99900 paise, 5% GST split out (CGST/SGST)', async () => {
    const p = await pendingOf([{ barcode: 'SHIRT', quantity: 1 }]);
    expect(mockRzpCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 99900 }));
    expect(p).toEqual(expect.objectContaining({ subtotal: 999, discountAmount: 0, tax: 47.57, total: 951.43, serverTotal: 999, amountPaise: 99900 }));
    expect(p.items[0]).toEqual(expect.objectContaining({
      barcode: 'SHIRT', price: 999, mrp: 1299, hsn: '6205', taxRuleCode: 'APPAREL_SLAB_2500', ratePercent: 5,
      lineTotalPaise: 99900, taxablePaise: 95143, taxPaise: 4757, cgstPaise: 2378, sgstPaise: 2379, igstPaise: 0, discountPaise: 0,
    }));
    expect(p.taxQuote).toEqual(expect.objectContaining({ version: '1.0.0', scheme: 'regular', docType: 'INV', interState: false, roundOff: 'none' }));
    expect(p.taxQuote.totals).toEqual(expect.objectContaining({ grandTotalPaise: 99900, taxPaise: 4757, roundOffPaise: 0 }));
    expect(p.taxQuote.taxSummary).toEqual([expect.objectContaining({ ratePercent: 5, taxablePaise: 95143, cgstPaise: 2378, sgstPaise: 2379 })]);
    expect(p.taxQuote.pricedAt).toBeInstanceOf(Date);
  });

  it('a store without a GST state is still priced, and flagged STORE_STATE_UNSET', async () => {
    const p = await pendingOf([{ barcode: 'SHIRT', quantity: 1 }]);
    expect(p.taxQuote.placeOfSupplyStateCode).toBeNull();
    expect(p.taxQuote.warnings).toContain('STORE_STATE_UNSET');
  });

  it('a store with a GSTIN gets its state from it', async () => {
    mockDb.store = { name: 'S', gstin: GSTIN_MH.toLowerCase() };
    const p = await pendingOf([{ barcode: 'SHIRT', quantity: 1 }]);
    expect(p.taxQuote.placeOfSupplyStateCode).toBe('27');
    expect(p.taxQuote.warnings).not.toContain('STORE_STATE_UNSET');
  });

  it('never rounds a scan-and-go bill to the rupee, whatever the counter setting', async () => {
    mockDb.store = { name: 'S', stateCode: '29', pos: { roundOff: 'nearest_rupee' } };
    product('TEE', { price: 189.5, mrp: 199, taxRuleCode: 'APPAREL_SLAB_2500' });
    const p = await pendingOf([{ barcode: 'TEE', quantity: 1 }]);
    expect(p.amountPaise).toBe(18950);
    expect(p.taxQuote.totals.roundOffPaise).toBe(0);
  });

  it('₹2,999 jacket is 18%; a 20% discount code moves it into the 5% slab (discount before slab)', async () => {
    const full = await pendingOf([{ barcode: 'JACKET', quantity: 1 }]);
    expect(full.items[0]).toEqual(expect.objectContaining({ ratePercent: 18, taxPaise: 45747 }));
    expect(full.amountPaise).toBe(299900);

    mockValidateDiscount.mockResolvedValue({ finalAmount: 2399.2, discountAmount: 599.8 });
    const disc = await pendingOf([{ barcode: 'JACKET', quantity: 1 }], 'save20');
    expect(mockValidateDiscount).toHaveBeenCalledWith({ code: 'SAVE20', storeId: STORE, subtotal: 2999 });
    expect(disc).toEqual(expect.objectContaining({ subtotal: 2999, discountAmount: 599.8, serverTotal: 2399.2, amountPaise: 239920, tax: 114.25 }));
    expect(disc.items[0]).toEqual(expect.objectContaining({ ratePercent: 5, discountPaise: 59980, lineTotalPaise: 239920 }));
    expect(disc.taxQuote.warnings).toContain('SLAB_CHANGED_BY_DISCOUNT:JACKET');
  });

  it('a bill discount is spread over lines by value (largest remainder, exact paise)', async () => {
    mockValidateDiscount.mockResolvedValue({ finalAmount: 1348.2 }); // 10% off 999 + 499
    const p = await pendingOf([{ barcode: 'SHIRT', quantity: 1 }, { barcode: 'BELT', quantity: 1 }], 'TEN');
    const shares = p.items.map((i) => i.discountPaise);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(14980);
    expect(p.items.reduce((a, i) => a + i.lineTotalPaise, 0)).toBe(p.amountPaise);
    p.items.forEach((i) => expect(i.taxablePaise + i.taxPaise).toBe(i.lineTotalPaise));
  });

  it('MRP 0 means "no MRP set": the product still sells, recorded with mrp = price', async () => {
    const p = await pendingOf([{ barcode: 'BELT', quantity: 2 }]);
    expect(p.amountPaise).toBe(99800);
    expect(p.items[0]).toEqual(expect.objectContaining({ mrp: 499, ratePercent: 18 }));
  });
});

describe('refusals before any payment is created', () => {
  it('a product without a tax rule cannot be sold (PRODUCT_TAX_MISSING, POS-TAX-011)', async () => {
    product('MUG', { name: 'Mug', price: 199, mrp: 199 });
    await expect(checkout([{ barcode: 'MUG', quantity: 1 }])).rejects.toMatchObject({
      extensions: { code: 'PRODUCT_TAX_MISSING', barcode: 'MUG' },
      message: expect.stringContaining('Mug'),
    });
    expect(mockRzpCreate).not.toHaveBeenCalled();
    expect(mockDb.pending.size).toBe(0);
  });

  it('a rule code with no version in force today is the same refusal', async () => {
    product('OLD', { price: 100, mrp: 100, taxRuleCode: 'GST_12' }); // ended 22 Sep 2025
    await expect(checkout([{ barcode: 'OLD', quantity: 1 }])).rejects.toMatchObject({ extensions: { code: 'PRODUCT_TAX_MISSING' } });
  });

  it('a price above MRP is refused (PRICE_ABOVE_MRP, POS-TAX-002)', async () => {
    product('HIGH', { name: 'Cap', price: 600, mrp: 500, taxRuleCode: 'GST_18' });
    await expect(checkout([{ barcode: 'HIGH', quantity: 1 }])).rejects.toMatchObject({ extensions: { code: 'PRICE_ABOVE_MRP', barcode: 'HIGH' } });
    expect(mockRzpCreate).not.toHaveBeenCalled();
  });
});

describe('composition and unregistered stores: no tax, bill of supply', () => {
  it.each([['composition', 'composition taxable person, not eligible to collect tax on supplies'], ['unregistered', null]])(
    '%s store charges the shelf price with tax 0',
    async (scheme, heading) => {
      mockDb.store = { name: 'S', gstScheme: scheme, stateCode: '27' };
      product('MUG', { price: 199, mrp: 199 }); // no rule needed when no tax is charged
      const p = await pendingOf([{ barcode: 'SHIRT', quantity: 1 }, { barcode: 'MUG', quantity: 1 }]);
      expect(p).toEqual(expect.objectContaining({ amountPaise: 119800, tax: 0, total: 1198, serverTotal: 1198 }));
      expect(p.taxQuote).toEqual(expect.objectContaining({ docType: 'BOS', heading, taxSummary: [] }));
      expect(mockTaxRuleFind).not.toHaveBeenCalled();
    },
  );
});

describe('through to the Order', () => {
  it('the order carries per-line GST and the quote; total + tax = grandTotal = shelf price', async () => {
    const r = await checkout([{ barcode: 'SHIRT', quantity: 2 }, { barcode: 'BELT', quantity: 1 }]);
    const order = await createOrder({ userId: 'u1', razorpayOrderId: r.id, razorpayPaymentId: 'pay_1', razorpaySignature: 'ok' });
    expect(order.grandTotal).toBe(2497);
    expect(Math.round(order.total * 100) + Math.round(order.tax * 100)).toBe(249700);
    expect(order.items[0]).toEqual(expect.objectContaining({ barcode: 'SHIRT', quantity: 2, price: 999, ratePercent: 5, lineTotalPaise: 199800 }));
    expect(order.items[1]).toEqual(expect.objectContaining({ barcode: 'BELT', ratePercent: 18, cgstPaise: 3806, sgstPaise: 3806 }));
    expect(order.taxQuote.totals.grandTotalPaise).toBe(249700);
  });

  it('a payment priced before WP-04 (flat 18% on top) becomes an order unchanged', async () => {
    mockDb.pending.set('rzp_old', {
      razorpayOrderId: 'rzp_old', userId: 'u1', storeId: STORE, status: 'pending',
      items: [{ barcode: 'SHIRT', name: 'Slim Shirt', price: 999, quantity: 1 }],
      subtotal: 999, discountAmount: 0, total: 999, tax: 179.82, serverTotal: 1178.82, amountPaise: 117882,
    });
    const order = await createOrder({ userId: 'u1', razorpayOrderId: 'rzp_old', razorpayPaymentId: 'pay_old', razorpaySignature: 'ok' });
    expect(order).toEqual(expect.objectContaining({ total: 999, tax: 179.82, grandTotal: 1178.82, taxQuote: null }));
  });
});

describe('storeTaxProfile', () => {
  it('defaults an empty profile to regular, state unknown', () => {
    expect(storeTaxProfile(null)).toEqual({ scheme: 'regular', stateCode: null, counterRoundOff: 'nearest_rupee', gstin: null });
  });
  it('prefers stateCode, else the GSTIN prefix; ignores an unknown scheme', () => {
    expect(storeTaxProfile({ stateCode: '29', gstin: GSTIN_MH }).stateCode).toBe('29');
    expect(storeTaxProfile({ gstin: ` ${GSTIN_MH.toLowerCase()} ` })).toEqual(expect.objectContaining({ stateCode: '27', gstin: GSTIN_MH }));
    expect(storeTaxProfile({ gstScheme: 'weird', pos: { roundOff: 'none' } })).toEqual(expect.objectContaining({ scheme: 'regular', counterRoundOff: 'none' }));
  });
});

describe('taxRuleRepo', () => {
  const AT_2026 = new Date('2026-12-12T00:00:00Z');
  const AT_2024 = new Date('2024-06-01T00:00:00Z');

  it('picks the version in force at the given time', async () => {
    const now = await taxRuleRepo.resolveRules(['GST_12', 'APPAREL_SLAB_1000', 'APPAREL_SLAB_2500'], AT_2026);
    expect(now.get('GST_12')).toBeNull();
    expect(now.get('APPAREL_SLAB_1000')).toBeNull();
    expect(now.get('APPAREL_SLAB_2500')).toEqual(expect.objectContaining({ code: 'APPAREL_SLAB_2500' }));
    const then = await taxRuleRepo.resolveRules(['GST_12'], AT_2024);
    expect(then.get('GST_12')).toEqual(expect.objectContaining({ ratePercent: 12 }));
  });

  it('caches every version of a code for 10 minutes, then reloads', async () => {
    await taxRuleRepo.resolveRules(['GST_18', 'GST_5', 'GST_18', '', null], AT_2026, { now: 0 });
    expect(mockTaxRuleFind).toHaveBeenCalledTimes(1);
    expect(mockTaxRuleFind.mock.calls[0][0]).toEqual({ code: { $in: ['GST_18', 'GST_5'] } });
    await taxRuleRepo.resolveRules(['GST_18'], AT_2024, { now: taxRuleRepo.CACHE_MS - 1 });
    expect(mockTaxRuleFind).toHaveBeenCalledTimes(1);
    await taxRuleRepo.resolveRules(['GST_18', 'GST_40'], AT_2026, { now: taxRuleRepo.CACHE_MS - 1 });
    expect(mockTaxRuleFind).toHaveBeenCalledTimes(2);
    expect(mockTaxRuleFind.mock.calls[1][0]).toEqual({ code: { $in: ['GST_40'] } });
    await taxRuleRepo.resolveRules(['GST_18'], AT_2026, { now: taxRuleRepo.CACHE_MS });
    expect(mockTaxRuleFind).toHaveBeenCalledTimes(3);
  });
});

describe('GSTIN check', () => {
  it('accepts a correct check character, rejects a wrong one or a bad shape', () => {
    expect(isValidGstin(GSTIN_MH)).toBe(true);
    expect(isValidGstin(` ${GSTIN_MH.toLowerCase()} `)).toBe(true);
    const wrong = GSTIN_MH.slice(0, 14) + (GSTIN_MH[14] === 'A' ? 'B' : 'A');
    expect(isValidGstin(wrong)).toBe(false);
    expect(isValidGstin('27AAPFU0939F1Y5')).toBe(false); // 14th must be Z
    expect(isValidGstin('')).toBe(false);
    expect(isValidGstin(null)).toBe(false);
  });
});

// Kareem (Mongoose 7) runs hooks with a callback.
const execPre = (hooks, name, ctx, args) => new Promise((res, rej) => hooks.execPre(name, ctx, args, (e) => (e ? rej(e) : res())));

describe('Product model (WP-04 fields)', () => {
  const { Real: Product } = ProductMock;

  it('validates HSN (4/6/8 digits), upper-cases the rule code, defaults to tax-inclusive PCS', async () => {
    const p = new Product({ barcode: '1', name: 'x', price: 10, mrp: 12, hsn: '620520', taxRuleCode: ' gst_5 ' });
    await expect(p.validate()).resolves.toBeUndefined();
    expect(p).toEqual(expect.objectContaining({ taxRuleCode: 'GST_5', priceIsTaxInclusive: true, uom: 'PCS' }));
    await expect(new Product({ barcode: '1', name: 'x', hsn: '62052' }).validate()).rejects.toThrow(/HSN/);
  });

  it('save keeps pricePaise / mrpPaise in step with the rupees (MRP 0 → null)', async () => {
    const hooks = Product.schema.s.hooks;
    const p = new Product({ barcode: '1', name: 'x', price: 189.5, mrp: 0 });
    await execPre(hooks, 'save', p, [{}]);
    expect(p.pricePaise).toBe(18950);
    expect(p.mrpPaise).toBeNull();
  });

  it('updates that set price / mrp also set the paise mirrors', async () => {
    const hooks = Product.schema.s.hooks;
    const q = Product.findOneAndUpdate({ _id: 'x' }, { $set: { price: 0.29, mrp: 1 } });
    await execPre(hooks, 'findOneAndUpdate', q, []);
    expect(q.getUpdate().$set).toEqual(expect.objectContaining({ pricePaise: 29, mrpPaise: 100 }));
    const q2 = Product.updateOne({ _id: 'x' }, { price: 5 });
    await execPre(hooks, 'updateOne', q2, []);
    expect(q2.getUpdate().$set).toEqual(expect.objectContaining({ pricePaise: 500 }));
    const q3 = Product.updateOne({ _id: 'x' }, { $set: { price: 5, pricePaise: 499 } });
    await execPre(hooks, 'updateOne', q3, []);
    expect(q3.getUpdate().$set.pricePaise).toBe(499); // an explicit value is kept
  });
});

describe('Store model (GST profile)', () => {
  const { Real: Store } = StoreMock;

  it('derives stateCode from a valid GSTIN; defaults the pos block', async () => {
    const s = new Store({ name: 'S', gstin: GSTIN_MH.toLowerCase() });
    await s.validate();
    expect(s).toEqual(expect.objectContaining({ gstin: GSTIN_MH, stateCode: '27', gstScheme: 'regular' }));
    expect(s.pos.enabled).toBe(false);
    expect(s.pos.roundOff).toBe('nearest_rupee');
  });

  it('rejects an invalid GSTIN, a stateCode that disagrees, and POS without a GSTIN', async () => {
    await expect(new Store({ name: 'S', gstin: '27AAPFU0939F1ZZ' }).validate()).rejects.toThrow(/GSTIN is not valid/);
    await expect(new Store({ name: 'S', gstin: GSTIN_MH, stateCode: '29' }).validate()).rejects.toThrow(/does not match/);
    await expect(new Store({ name: 'S', pos: { enabled: true } }).validate()).rejects.toThrow(/GSTIN is required/);
    await expect(new Store({ name: 'S', gstScheme: 'unregistered', pos: { enabled: true } }).validate()).resolves.toBeUndefined();
    await expect(new Store({ name: 'S' }).validate()).resolves.toBeUndefined();
  });
});

describe('M01 store GST profile', () => {
  const Store = createModel({ name: 'Store' });
  const quiet = () => {};

  beforeEach(() => Store.reset([
    { name: 'Legacy', storeCode: 'L1' },
    { name: 'HasGstin', storeCode: 'G1', gstin: GSTIN_MH, gstScheme: 'regular', pos: { enabled: true, roundOff: 'none' } },
    { name: 'BadGstin', storeCode: 'B1', gstin: 'NOTAGSTIN', gstScheme: 'regular', aatoBand: 'le5cr', returnPolicyDays: 7,
      pos: { ...m001.POS_DEFAULTS } },
  ]));

  it('dry run writes nothing and reports what the owner must fill in', async () => {
    const lines = [];
    const res = await m001.run({ apply: false, Store, log: (l) => lines.push(l) });
    expect(res).toEqual({ stores: 3, toUpdate: 2, updated: 0, needsOwner: 2 });
    expect(Store.updateOne).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/OWNER L1 Legacy: no GSTIN; no stateCode/);
    expect(lines.join('\n')).toMatch(/OWNER B1 BadGstin: invalid GSTIN NOTAGSTIN/);
  });

  it('apply fills defaults, keeps existing pos values, takes stateCode from the GSTIN; second run is a no-op', async () => {
    await m001.run({ apply: true, Store, log: quiet });
    const [legacy, withGstin] = Store.rows;
    expect(legacy).toEqual(expect.objectContaining({ gstScheme: 'regular', aatoBand: 'le5cr', returnPolicyDays: 7 }));
    expect(legacy.pos).toEqual(m001.POS_DEFAULTS);
    expect(withGstin.stateCode).toBe('27');
    expect(withGstin.pos).toEqual(expect.objectContaining({ enabled: true, roundOff: 'none', receiptWidthMm: 80 }));
    const again = await m001.run({ apply: true, Store, log: quiet });
    expect(again.toUpdate).toBe(0);
  });
});

describe('M02 product paise + tax rule', () => {
  const Product = createModel({ name: 'Product' });
  const quiet = () => {};

  beforeEach(() => Product.reset([
    { barcode: 'A', name: 'Tee', price: 499, mrp: 599, category: { main: "Men's Wear", sub: 'T-Shirts' } },
    { barcode: 'B', name: 'Runner', price: 2999.5, mrp: 0, category: { main: 'Footwear', sub: 'Sports Shoes' } },
    { barcode: 'C', name: 'Mug', price: 199, mrp: 150, category: { main: 'Home' } },
    { barcode: 'D', name: 'Set', price: 10, mrp: 10, taxRuleCode: 'GST_5', pricePaise: 1000, mrpPaise: 1000, priceIsTaxInclusive: true },
  ]));

  it('maps categories by whole words, footwear before apparel', () => {
    expect(m002.ruleForCategory({ main: 'Footwear', sub: 'Sports Shoes' })).toBe('FOOTWEAR_SLAB_2500');
    expect(m002.ruleForCategory({ main: 'Kids', sub: 'Jeans' })).toBe('APPAREL_SLAB_2500');
    expect(m002.ruleForCategory({ main: 'Laptops' })).toBeNull();
    expect(m002.ruleForCategory(undefined)).toBeNull();
  });

  it('dry run counts; apply writes paise, rules and the inclusive flag; unmapped and above-MRP are reported', async () => {
    const lines = [];
    const dry = await m002.run({ apply: false, Product, log: (l) => lines.push(l) });
    expect(dry).toEqual(expect.objectContaining({ products: 4, toUpdate: 3, updated: 0, unmapped: 1, aboveMrp: 1 }));
    expect(Product.rows[0].pricePaise).toBeUndefined();
    expect(lines.join('\n')).toMatch(/ABOVE MRP C Mug/);
    expect(lines.join('\n')).toMatch(/NO RULE \(category Home \/ \(none\)\): 1 products/);

    await m002.run({ apply: true, Product, log: quiet });
    const [a, b, c, d] = Product.rows;
    expect(a).toEqual(expect.objectContaining({ pricePaise: 49900, mrpPaise: 59900, taxRuleCode: 'APPAREL_SLAB_2500', priceIsTaxInclusive: true }));
    expect(b).toEqual(expect.objectContaining({ pricePaise: 299950, taxRuleCode: 'FOOTWEAR_SLAB_2500' }));
    expect(b.mrpPaise ?? null).toBeNull(); // MRP 0: no MRP
    expect(c.taxRuleCode).toBeUndefined();
    expect(d.taxRuleCode).toBe('GST_5'); // existing rule never overwritten
    expect((await m002.run({ apply: true, Product, log: quiet })).toUpdate).toBe(0);
  });

  it('--default-rule fills what the map cannot place', async () => {
    await m002.run({ apply: true, Product, defaultRule: 'GST_18', log: quiet });
    expect(Product.rows[2].taxRuleCode).toBe('GST_18');
  });
});
