'use strict';

/**
 * Scan-and-go cart pricing through the GST engine (WP-04; 04 §5.1).
 *
 * Shelf prices are tax-inclusive (POS-TAX-001): the shopper pays the shelf
 * price, less any discount, and GST is split OUT of that amount per line.
 * Nothing is added on top. The result is what the Razorpay order is created
 * for and what the PendingPayment, and later the Order, record.
 *
 * Price source: the rupee fields `price` / `mrp`, which every writer
 * (admin, bulk upload) still sets today. pricePaise / mrpPaise are kept in step
 * by the Product hooks and migration 002, and become the source once the admin
 * writes paise (WP-04 admin part).
 */

const { GraphQLError } = require('graphql');
const Product = require('../models/Product');
const Store = require('../models/Store');
const { validateDiscountCode } = require('./discountService');
const { computeBill, TaxEngineError, ERROR_CODES } = require('./taxEngine');
const { resolveRules } = require('./taxRuleRepo');
const { toPaise, fromPaise } = require('../utils/money');

const SCHEMES = ['regular', 'composition', 'unregistered'];

/** Placeholder state for a store whose GST profile has no state yet. B2C sales are intra-state either way. */
const STATE_UNSET = 'UNSET';

const SCAN_GO_ROUND_OFF = 'none';

function badInput(message, code = 'BAD_USER_INPUT', extra = {}) {
  return new GraphQLError(message, { extensions: { code, ...extra } });
}

/**
 * The store's GST settings for pricing, with the defaults of 02 §1.1 for a
 * store that has not filled in its GST profile yet.
 * counterRoundOff is the store's POS setting; scan-and-go never rounds (below).
 * @returns {{scheme: string, stateCode: string|null, counterRoundOff: 'nearest_rupee'|'none', gstin: string|null}}
 */
function storeTaxProfile(store) {
  const s = store || {};
  const gstin = typeof s.gstin === 'string' && s.gstin.trim() ? s.gstin.trim().toUpperCase() : null;
  const stateCode = (typeof s.stateCode === 'string' && s.stateCode.trim()) || (gstin ? gstin.slice(0, 2) : null);
  return {
    scheme: SCHEMES.includes(s.gstScheme) ? s.gstScheme : 'regular',
    stateCode,
    counterRoundOff: s.pos && s.pos.roundOff === 'none' ? 'none' : 'nearest_rupee',
    gstin,
  };
}

/** Rupees on the catalogue to paise; MRP 0 / missing means "no MRP set". */
function catalogPaise(product) {
  const pricePaise = toPaise(Number(product.price) || 0);
  const mrp = Number(product.mrp);
  const mrpPaise = Number.isFinite(mrp) && mrp > 0 ? toPaise(mrp) : null;
  return { pricePaise, mrpPaise };
}

/** A shopper-facing GraphQL error for an engine refusal. */
function engineErrorToGraphQL(err, productsByBarcode) {
  const key = err.details && err.details.key;
  const name = (key && productsByBarcode.get(key) && productsByBarcode.get(key).name) || key || 'An item';
  switch (err.code) {
    case ERROR_CODES.PRODUCT_TAX_MISSING:
      return badInput(`${name} can't be sold yet: its tax setup is incomplete. Please ask the store staff.`, 'PRODUCT_TAX_MISSING', { barcode: key });
    case ERROR_CODES.PRICE_ABOVE_MRP:
      return badInput(`${name} is priced above its MRP and can't be sold. Please ask the store staff.`, 'PRICE_ABOVE_MRP', { barcode: key });
    case ERROR_CODES.TAX_RULE_INVALID:
      return badInput(`${name} can't be sold right now: its tax rule is invalid. Please ask the store staff.`, 'TAX_RULE_INVALID', { barcode: key });
    default:
      return badInput(err.message, err.code);
  }
}

/**
 * Prices a normalised cart.
 *
 * @param {Object} p
 * @param {*} p.storeId
 * @param {Map<string, {quantity: number, entryMethod: string}>} p.lines  barcode → line (already validated)
 * @param {string|null} [p.discountCode]  upper-cased code or null
 * @param {Date} [p.at]  invoice instant used to pick tax rules
 * @returns {Promise<{items: Object[], quote: Object, discountCode: string|null,
 *   legacy: {subtotal: number, discountAmount: number, total: number, tax: number, serverTotal: number, amountPaise: number}}>}
 * @throws {GraphQLError} PRODUCT_UNAVAILABLE, OUT_OF_STOCK, PRODUCT_TAX_MISSING, PRICE_ABOVE_MRP, …
 */
async function quoteCart({ storeId, lines, discountCode = null, at = new Date() }) {
  const store = await Store.findById(storeId);
  const profile = storeTaxProfile(store);

  // Catalogue lookups. Unavailable (soft-deleted) products and insufficient
  // stock are rejected here, before the customer is asked to pay.
  const products = new Map();
  for (const [barcode, { quantity }] of lines) {
    const product = await Product.findOne({ barcode, storeId, isAvailable: { $ne: false } });
    if (!product) {
      throw badInput(`Product not found or no longer available: ${barcode}`, 'PRODUCT_UNAVAILABLE');
    }
    if ((product.stock ?? 0) < quantity) {
      throw badInput(`Only ${product.stock ?? 0} left of ${product.name}`, 'OUT_OF_STOCK');
    }
    products.set(barcode, product);
  }

  const rules = profile.scheme === 'regular'
    ? await resolveRules([...products.values()].map((p) => p.taxRuleCode), at)
    : new Map();

  const engineLines = [];
  let grossPaise = 0;
  for (const [barcode, { quantity }] of lines) {
    const product = products.get(barcode);
    const { pricePaise, mrpPaise } = catalogPaise(product);
    grossPaise += pricePaise * quantity;
    engineLines.push({
      key: barcode,
      qty: quantity,
      unitPricePaise: pricePaise,
      mrpPaise,
      rule: product.taxRuleCode ? rules.get(product.taxRuleCode) || null : null,
    });
  }

  // Server-validated discount code, on the shelf-price (tax-inclusive) total.
  // The engine spreads it over the lines by value before choosing slabs
  // (POS-TAX-005), so a discount can move an apparel piece into the 5% slab.
  let billDiscountPaise = 0;
  if (discountCode) {
    const discount = await validateDiscountCode({ code: discountCode, storeId, subtotal: fromPaise(grossPaise) });
    if (discount) {
      const afterPaise = Math.min(grossPaise, Math.max(0, toPaise(Number(discount.finalAmount) || 0)));
      billDiscountPaise = grossPaise - afterPaise;
    }
  }

  let bill;
  try {
    bill = computeBill({
      scheme: profile.scheme,
      storeStateCode: profile.stateCode || STATE_UNSET,
      buyerStateCode: null, // scan-and-go is B2C: place of supply is the store's state
      // Scan-and-go is paid online to the paisa, so the shopper is charged exactly
      // the shelf prices less discount: no rupee round-off. The store's
      // pos.roundOff applies to counter bills (cash) only.
      roundOff: SCAN_GO_ROUND_OFF,
      lines: engineLines,
      billDiscount: billDiscountPaise ? { amountPaise: billDiscountPaise } : null,
    });
  } catch (err) {
    if (err instanceof TaxEngineError) throw engineErrorToGraphQL(err, products);
    throw err;
  }

  const t = bill.totals;
  if (t.grandTotalPaise < 100) throw badInput('Order total must be at least ₹1');

  const byKey = new Map(bill.lines.map((l) => [l.key, l]));
  const items = [];
  for (const [barcode, { quantity, entryMethod }] of lines) {
    const product = products.get(barcode);
    const l = byKey.get(barcode);
    items.push({
      barcode,
      name: product.name,
      mrp: l.mrpPaise == null ? fromPaise(l.unitPricePaise) : fromPaise(l.mrpPaise),
      price: fromPaise(l.unitPricePaise), // tax-inclusive shelf price per piece
      quantity,
      sku: product.sku ?? undefined,
      description: product.description ?? undefined,
      // Catalogue snapshot for exit staff, plus the client's entry hint.
      color: product.color || undefined,
      size: product.size?.garment || product.size?.actual || undefined,
      entryMethod,
      // Per-line GST from the engine (04 §5.1), integer paise.
      hsn: product.hsn || undefined,
      taxRuleCode: l.ruleCode || undefined,
      ratePercent: l.ratePercent,
      cessPercent: l.cessPercent,
      discountPaise: l.lineDiscountPaise + l.offerSharePaise + l.billDiscountSharePaise,
      lineTotalPaise: l.lineTotalPaise,
      taxablePaise: l.taxablePaise,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      cessPaise: l.cessPaise,
      taxPaise: l.taxPaise,
    });
  }

  const quote = {
    version: bill.version,
    pricedAt: at,
    scheme: profile.scheme,
    docType: bill.docType,
    heading: bill.heading,
    interState: bill.interState,
    placeOfSupplyStateCode: profile.stateCode ? bill.placeOfSupplyStateCode : null,
    roundOff: SCAN_GO_ROUND_OFF,
    totals: t,
    taxSummary: bill.taxSummary,
    warnings: profile.stateCode ? bill.warnings : [...bill.warnings, 'STORE_STATE_UNSET'],
  };

  // Legacy rupee fields, kept so every existing reader still adds up:
  // total + tax === serverTotal (S-7). `total` is now the amount before tax
  // (taxable value + round-off), no longer a base that tax is added to.
  const legacy = {
    subtotal: fromPaise(t.grossPaise),
    discountAmount: fromPaise(t.discountPaise),
    total: fromPaise(t.grandTotalPaise - t.taxPaise),
    tax: fromPaise(t.taxPaise),
    serverTotal: fromPaise(t.grandTotalPaise),
    amountPaise: t.grandTotalPaise,
  };

  return { items, quote, discountCode, legacy };
}

module.exports = { quoteCart, storeTaxProfile, catalogPaise, STATE_UNSET };
