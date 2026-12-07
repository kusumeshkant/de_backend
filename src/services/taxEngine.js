'use strict';

/**
 * GST tax engine (WP-02; spec 04, research 18).
 *
 * A pure function: no database, no clock, no environment. The caller resolves
 * each line's TaxRule for the invoice date (resolveRule below) and passes it
 * in. Every amount is integer paise; all maths is exact (BigInt) so the Dart
 * port in dq_pos_core gives the same paise for every case in
 * tests/fixtures/tax_cases.json.
 *
 * Rules implemented (requirement IDs from 04):
 *   POS-TAX-001 prices are tax-inclusive: tax is split out, never added.
 *   POS-TAX-002 a line total can never exceed mrpPaise × qty  → PRICE_ABOVE_MRP.
 *   POS-TAX-004 slab rules test the per-piece value EXCLUDING GST, after every
 *               discount on the invoice, lower rate first; dead-band warning.
 *   POS-TAX-005 multi-item offers (BOGO, 3-for-2) and bill discounts are
 *               allocated to lines by value (largest remainder) BEFORE the slab
 *               test. Order: line discount → offers → bill discount.
 *   POS-TAX-006 taxable = round(lineTotal × 100 / (100 + rate + cess)), half-up.
 *   POS-TAX-007 intra-state CGST = floor(gst / 2), SGST = rest; inter-state IGST.
 *   POS-TAX-008 composition → BOS with the Rule 5(1)(g) heading, no tax, no
 *               inter-state; unregistered → BOS, no tax.
 *   POS-TAX-009 optional round-off of the bill to the nearest rupee.
 *   POS-TAX-012 tax summary grouped by rate.
 *
 * Slab boundary meaning (CA Q1, Q2): a slab applies when the ex-GST value per
 * piece is ≤ upToPaise ("not exceeding"). Slabs are tried from the lowest rate.
 */

const {
  divRoundHalfUp,
  allocateProportionally,
  roundToRupee,
  percentToBasisPoints,
} = require('../utils/money');

const TAX_ENGINE_VERSION = '1.0.0';

const SCHEMES = Object.freeze(['regular', 'composition', 'unregistered']);
const ROUND_OFF_MODES = Object.freeze(['nearest_rupee', 'none']);
const RULE_TYPES = Object.freeze(['fixed', 'slab_by_unit_value', 'exempt', 'nil']);

const COMPOSITION_HEADING =
  'composition taxable person, not eligible to collect tax on supplies';

/** Window under a slab limit (ex-GST, per piece) that raises NEAR_SLAB_BOUNDARY: ₹10. */
const NEAR_BOUNDARY_PAISE = 1000;

const BP = 10000n; // 100% in basis points

const ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  PRODUCT_TAX_MISSING: 'PRODUCT_TAX_MISSING',
  TAX_RULE_INVALID: 'TAX_RULE_INVALID',
  PRICE_ABOVE_MRP: 'PRICE_ABOVE_MRP',
  DISCOUNT_EXCEEDS_VALUE: 'DISCOUNT_EXCEEDS_VALUE',
  INTER_STATE_NOT_ALLOWED: 'INTER_STATE_NOT_ALLOWED',
});

class TaxEngineError extends Error {
  /**
   * @param {string} code  one of ERROR_CODES (resolvers map it to GraphQLError extensions.code)
   * @param {string} message
   * @param {Object} [details] e.g. { key } of the offending line
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TaxEngineError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => {
  throw new TaxEngineError(code, message, details);
};

function isNonNegInt(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function requireNonNegInt(v, name, details) {
  if (!isNonNegInt(v)) fail(ERROR_CODES.INVALID_INPUT, `${name} must be a non-negative integer (paise), got ${v}`, details);
  return v;
}

function bpOf(percent, name, details) {
  try {
    return percentToBasisPoints(percent, name);
  } catch (e) {
    return fail(ERROR_CODES.TAX_RULE_INVALID, e.message, details);
  }
}

// ── Rules ───────────────────────────────────────────────────────────────────

/**
 * Normalise a TaxRule (plain object or Mongoose doc) into integer basis points.
 * @returns {{code, type, rateBp, cessBp, slabs: Array<{upToPaise: number|null, rateBp: number}>}}
 */
function normaliseRule(rule, details) {
  if (!rule || typeof rule !== 'object') {
    fail(ERROR_CODES.PRODUCT_TAX_MISSING, 'line has no tax rule', details);
  }
  const type = rule.type;
  if (!RULE_TYPES.includes(type)) fail(ERROR_CODES.TAX_RULE_INVALID, `unknown tax rule type ${type}`, details);
  const cessBp = bpOf(rule.cessPercent == null ? 0 : rule.cessPercent, 'cessPercent', details);
  const out = { code: rule.code || null, type, rateBp: 0, cessBp, slabs: [] };

  if (type === 'fixed') {
    if (rule.ratePercent == null) fail(ERROR_CODES.TAX_RULE_INVALID, `fixed rule ${rule.code} has no ratePercent`, details);
    out.rateBp = bpOf(rule.ratePercent, 'ratePercent', details);
  } else if (type === 'slab_by_unit_value') {
    const slabs = Array.isArray(rule.slabs) ? rule.slabs : [];
    if (slabs.length === 0) fail(ERROR_CODES.TAX_RULE_INVALID, `slab rule ${rule.code} has no slabs`, details);
    out.slabs = slabs
      .map((s) => ({
        upToPaise: s.upToPaise == null ? null : s.upToPaise,
        rateBp: bpOf(s.ratePercent, 'slab ratePercent', details),
      }))
      .sort((a, b) => a.rateBp - b.rateBp);
    // Lower rate ⇔ lower limit; only the highest slab is open-ended.
    out.slabs.forEach((s, i) => {
      const last = i === out.slabs.length - 1;
      if (last ? s.upToPaise !== null : !isNonNegInt(s.upToPaise)) {
        fail(ERROR_CODES.TAX_RULE_INVALID, `slab rule ${rule.code}: only the highest-rate slab may be open-ended`, details);
      }
      if (i > 0 && !last && s.upToPaise <= out.slabs[i - 1].upToPaise) {
        fail(ERROR_CODES.TAX_RULE_INVALID, `slab rule ${rule.code}: limits must rise with the rate`, details);
      }
    });
  }
  return out;
}

/** lineTotal / qty ÷ (1 + rate + cess) ≤ limit, exactly (cross-multiplied). */
function exGstPerPieceAtMost(lineTotal, qty, rateBp, cessBp, limitPaise) {
  return BigInt(lineTotal) * BP <= BigInt(limitPaise) * (BP + BigInt(rateBp) + BigInt(cessBp)) * BigInt(qty);
}

/**
 * Pick the rate for `lineTotal` paise spread over `qty` pieces.
 * @returns {{rateBp: number, deadBand: boolean, nearBoundary: boolean}}
 */
function pickRate(nrule, lineTotal, qty) {
  if (nrule.type === 'fixed') return { rateBp: nrule.rateBp, deadBand: false, nearBoundary: false };
  if (nrule.type !== 'slab_by_unit_value') return { rateBp: 0, deadBand: false, nearBoundary: false };

  const { slabs, cessBp } = nrule;
  let j = slabs.findIndex((s) => s.upToPaise === null
    || exGstPerPieceAtMost(lineTotal, qty, s.rateBp, cessBp, s.upToPaise));
  if (j === -1) j = slabs.length - 1; // unreachable: the last slab is open-ended
  const chosen = slabs[j];

  // Dead band (18 §3): the lower slab's limit is exceeded when its own rate is
  // backed out, but would NOT be when the higher rate is backed out.
  const deadBand = j > 0
    && exGstPerPieceAtMost(lineTotal, qty, chosen.rateBp, cessBp, slabs[j - 1].upToPaise);

  // Near boundary: taxed at a capped slab and within ₹10 (ex-GST) of its limit.
  const nearBoundary = chosen.upToPaise !== null
    && !exGstPerPieceAtMost(lineTotal, qty, chosen.rateBp, cessBp, chosen.upToPaise - NEAR_BOUNDARY_PAISE);

  return { rateBp: chosen.rateBp, deadBand, nearBoundary };
}

/**
 * Pick the rule in force for `code` at instant `at` from a list of TaxRule
 * documents. Effective window is half-open: effectiveFrom ≤ at < effectiveTo.
 * When windows overlap, the latest effectiveFrom wins. Returns null if none.
 */
function resolveRule(rules, code, at) {
  const t = (at instanceof Date ? at : new Date(at)).getTime();
  if (Number.isNaN(t)) fail(ERROR_CODES.INVALID_INPUT, `invalid date ${at}`);
  let best = null;
  for (const r of rules || []) {
    if (!r || r.code !== code) continue;
    const from = new Date(r.effectiveFrom).getTime();
    const to = r.effectiveTo == null ? Infinity : new Date(r.effectiveTo).getTime();
    if (from <= t && t < to && (!best || from > new Date(best.effectiveFrom).getTime())) best = r;
  }
  return best;
}

/**
 * Upload / product-edit check for one tax-inclusive unit price (04 §3: "Product
 * upload and edit raise DEAD_BAND too"). Same slab logic as a bill line of qty 1.
 * @returns {{ratePercent: number, warnings: string[]}} warnings ⊂ ['DEAD_BAND', 'NEAR_SLAB_BOUNDARY']
 */
function checkUnitPrice(rule, unitPricePaise) {
  requireNonNegInt(unitPricePaise, 'unitPricePaise');
  const pick = pickRate(normaliseRule(rule, {}), unitPricePaise, 1);
  const warnings = [];
  if (pick.deadBand) warnings.push('DEAD_BAND');
  if (pick.nearBoundary) warnings.push('NEAR_SLAB_BOUNDARY');
  return { ratePercent: pick.rateBp / 100, warnings };
}

// ── Bill ────────────────────────────────────────────────────────────────────

function validateInput(input) {
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_INPUT, 'input is required');
  const { scheme, storeStateCode, buyerStateCode = null, roundOff = 'none', lines } = input;
  if (!SCHEMES.includes(scheme)) fail(ERROR_CODES.INVALID_INPUT, `scheme must be one of ${SCHEMES.join(', ')}`);
  if (typeof storeStateCode !== 'string' || !storeStateCode) fail(ERROR_CODES.INVALID_INPUT, 'storeStateCode is required');
  if (buyerStateCode !== null && (typeof buyerStateCode !== 'string' || !buyerStateCode)) {
    fail(ERROR_CODES.INVALID_INPUT, 'buyerStateCode must be a state code or null');
  }
  if (!ROUND_OFF_MODES.includes(roundOff)) fail(ERROR_CODES.INVALID_INPUT, `roundOff must be one of ${ROUND_OFF_MODES.join(', ')}`);
  if (!Array.isArray(lines) || lines.length === 0) fail(ERROR_CODES.INVALID_INPUT, 'at least one line is required');

  const keys = new Set();
  lines.forEach((l, i) => {
    const d = { key: l && l.key, index: i };
    if (!l || typeof l.key !== 'string' || !l.key) fail(ERROR_CODES.INVALID_INPUT, `line ${i}: key is required`, d);
    if (keys.has(l.key)) fail(ERROR_CODES.INVALID_INPUT, `duplicate line key ${l.key}`, d);
    keys.add(l.key);
    if (!Number.isSafeInteger(l.qty) || l.qty <= 0) fail(ERROR_CODES.INVALID_INPUT, `line ${l.key}: qty must be a positive integer`, d);
    requireNonNegInt(l.unitPricePaise, `line ${l.key}: unitPricePaise`, d);
    if (l.mrpPaise != null) requireNonNegInt(l.mrpPaise, `line ${l.key}: mrpPaise`, d);
    if (l.lineDiscountPaise != null) requireNonNegInt(l.lineDiscountPaise, `line ${l.key}: lineDiscountPaise`, d);
  });
  return { scheme, storeStateCode, buyerStateCode, roundOff, lines, keys };
}

/**
 * Price a bill.
 *
 * @param {Object} input
 * @param {'regular'|'composition'|'unregistered'} input.scheme   the store's GST scheme
 * @param {string} input.storeStateCode    2-digit GST state code, e.g. '29'
 * @param {string|null} [input.buyerStateCode]  B2B buyer's state; null for B2C (place of supply = store state)
 * @param {'nearest_rupee'|'none'} [input.roundOff='none']
 * @param {Array<{key: string, qty: number, unitPricePaise: number, mrpPaise?: number|null,
 *                lineDiscountPaise?: number, rule?: Object}>} input.lines
 *        key = barcode (unique per bill); unitPricePaise is tax-inclusive;
 *        rule = resolved TaxRule (required when scheme is 'regular').
 * @param {Array<{code?: string, lineKeys: string[], discountPaise: number}>} [input.offers]
 *        multi-item offers (BOGO, 3-for-2): discountPaise is spread over the named lines.
 * @param {{percent?: number, amountPaise?: number}|null} [input.billDiscount]
 * @returns {{version, docType, heading, interState, placeOfSupplyStateCode,
 *            lines: Object[], totals: Object, taxSummary: Object[], warnings: string[]}}
 * @throws {TaxEngineError}
 */
function computeBill(input) {
  const { scheme, storeStateCode, buyerStateCode, roundOff, lines, keys } = validateInput(input);
  const interState = buyerStateCode !== null && buyerStateCode !== storeStateCode;
  if (scheme === 'composition' && interState) {
    fail(ERROR_CODES.INTER_STATE_NOT_ALLOWED, 'a composition store cannot make an inter-state supply');
  }
  const regular = scheme === 'regular';

  // 1. Line discounts.
  const work = lines.map((l) => {
    const gross = l.qty * l.unitPricePaise;
    if (!Number.isSafeInteger(gross)) fail(ERROR_CODES.INVALID_INPUT, `line ${l.key}: amount too large`, { key: l.key });
    const lineDiscount = l.lineDiscountPaise || 0;
    if (lineDiscount > gross) {
      fail(ERROR_CODES.DISCOUNT_EXCEEDS_VALUE, `line ${l.key}: discount is more than the line value`, { key: l.key });
    }
    return {
      src: l,
      gross,
      lineDiscount,
      offerShare: 0,
      billShare: 0,
      value: gross - lineDiscount, // running value after each discount step
      nrule: regular ? normaliseRule(l.rule, { key: l.key }) : null,
    };
  });
  const byKey = new Map(work.map((w) => [w.src.key, w]));

  // 2. Multi-item offers, each spread over its own lines (Circular 92/11/2019).
  for (const [i, offer] of (input.offers || []).entries()) {
    const d = { offer: (offer && offer.code) || i };
    if (!offer || !Array.isArray(offer.lineKeys) || offer.lineKeys.length === 0) {
      fail(ERROR_CODES.INVALID_INPUT, `offer ${d.offer}: lineKeys is required`, d);
    }
    if (new Set(offer.lineKeys).size !== offer.lineKeys.length) fail(ERROR_CODES.INVALID_INPUT, `offer ${d.offer}: duplicate line key`, d);
    offer.lineKeys.forEach((k) => {
      if (!keys.has(k)) fail(ERROR_CODES.INVALID_INPUT, `offer ${d.offer}: unknown line ${k}`, d);
    });
    requireNonNegInt(offer.discountPaise, `offer ${d.offer}: discountPaise`, d);
    const members = offer.lineKeys.map((k) => byKey.get(k));
    const pool = members.reduce((a, w) => a + w.value, 0);
    if (offer.discountPaise > pool) fail(ERROR_CODES.DISCOUNT_EXCEEDS_VALUE, `offer ${d.offer}: discount is more than its lines' value`, d);
    allocateProportionally(offer.discountPaise, members.map((w) => w.value)).forEach((share, k) => {
      members[k].offerShare += share;
      members[k].value -= share;
    });
  }

  // 3. Bill discount, spread over every line by value.
  const bd = input.billDiscount || null;
  const afterOffers = work.reduce((a, w) => a + w.value, 0);
  let billDiscountTotal = 0;
  if (bd) {
    const hasPct = bd.percent != null;
    const hasAmt = bd.amountPaise != null;
    if (hasPct && hasAmt) fail(ERROR_CODES.INVALID_INPUT, 'billDiscount takes percent or amountPaise, not both');
    if (hasPct) {
      let pctBp;
      try { pctBp = percentToBasisPoints(bd.percent, 'billDiscount.percent'); } catch (e) { fail(ERROR_CODES.INVALID_INPUT, e.message); }
      if (pctBp > 10000) fail(ERROR_CODES.DISCOUNT_EXCEEDS_VALUE, 'bill discount is more than 100%');
      billDiscountTotal = divRoundHalfUp(BigInt(afterOffers) * BigInt(pctBp), BP);
    } else if (hasAmt) {
      billDiscountTotal = requireNonNegInt(bd.amountPaise, 'billDiscount.amountPaise');
    }
  }
  if (billDiscountTotal > afterOffers) fail(ERROR_CODES.DISCOUNT_EXCEEDS_VALUE, 'bill discount is more than the bill value');
  allocateProportionally(billDiscountTotal, work.map((w) => w.value)).forEach((share, k) => {
    work[k].billShare = share;
    work[k].value -= share;
  });

  // 4. Per line: MRP check, rate, split.
  const warnings = [];
  const outLines = work.map((w) => {
    const l = w.src;
    const lineTotal = w.value;
    if (l.mrpPaise != null && lineTotal > l.mrpPaise * l.qty) {
      fail(ERROR_CODES.PRICE_ABOVE_MRP, `line ${l.key}: price is above MRP`, { key: l.key });
    }
    const line = {
      key: l.key,
      qty: l.qty,
      unitPricePaise: l.unitPricePaise,
      mrpPaise: l.mrpPaise == null ? null : l.mrpPaise,
      grossPaise: w.gross,
      lineDiscountPaise: w.lineDiscount,
      offerSharePaise: w.offerShare,
      billDiscountSharePaise: w.billShare,
      lineTotalPaise: lineTotal,
      ruleCode: w.nrule ? w.nrule.code : (l.rule && l.rule.code) || null,
      ratePercent: 0,
      cessPercent: 0,
      taxablePaise: lineTotal,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      cessPaise: 0,
      taxPaise: 0,
    };
    if (!regular) return line;

    const { nrule } = w;
    const pick = pickRate(nrule, lineTotal, l.qty);
    if (nrule.type === 'slab_by_unit_value' && lineTotal !== w.gross) {
      const undiscounted = pickRate(nrule, w.gross, l.qty);
      if (undiscounted.rateBp !== pick.rateBp) warnings.push(`SLAB_CHANGED_BY_DISCOUNT:${l.key}`);
    }
    if (pick.deadBand) warnings.push(`DEAD_BAND:${l.key}`);
    if (pick.nearBoundary) warnings.push(`NEAR_SLAB_BOUNDARY:${l.key}`);

    const cessBp = nrule.type === 'exempt' || nrule.type === 'nil' ? 0 : nrule.cessBp;
    const denom = BP + BigInt(pick.rateBp) + BigInt(cessBp);
    const taxable = divRoundHalfUp(BigInt(lineTotal) * BP, denom);
    const tax = lineTotal - taxable;
    const cess = Math.min(tax, divRoundHalfUp(BigInt(taxable) * BigInt(cessBp), BP));
    const gst = tax - cess;
    line.ratePercent = pick.rateBp / 100;
    line.cessPercent = cessBp / 100;
    line.taxablePaise = taxable;
    line.taxPaise = tax;
    line.cessPaise = cess;
    if (interState) {
      line.igstPaise = gst;
    } else {
      line.cgstPaise = Math.floor(gst / 2);
      line.sgstPaise = gst - line.cgstPaise;
    }
    return line;
  });

  // 5. Totals and round-off.
  const sum = (f) => outLines.reduce((a, x) => a + x[f], 0);
  const subtotal = sum('lineTotalPaise');
  const grand = roundOff === 'nearest_rupee' ? roundToRupee(subtotal) : subtotal;
  const totals = {
    grossPaise: sum('grossPaise'),
    lineDiscountPaise: sum('lineDiscountPaise'),
    offerDiscountPaise: sum('offerSharePaise'),
    billDiscountPaise: sum('billDiscountSharePaise'),
    discountPaise: sum('lineDiscountPaise') + sum('offerSharePaise') + sum('billDiscountSharePaise'),
    taxablePaise: sum('taxablePaise'),
    cgstPaise: sum('cgstPaise'),
    sgstPaise: sum('sgstPaise'),
    igstPaise: sum('igstPaise'),
    cessPaise: sum('cessPaise'),
    taxPaise: sum('taxPaise'),
    subtotalPaise: subtotal,
    roundOffPaise: grand - subtotal,
    grandTotalPaise: grand,
  };

  // 6. Tax summary by (rate, cess), ascending. Empty for bills of supply.
  const taxSummary = [];
  if (regular) {
    const groups = new Map();
    for (const x of outLines) {
      const k = `${x.ratePercent}|${x.cessPercent}`;
      if (!groups.has(k)) {
        groups.set(k, {
          ratePercent: x.ratePercent, cessPercent: x.cessPercent,
          taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0,
        });
      }
      const g = groups.get(k);
      g.taxablePaise += x.taxablePaise;
      g.cgstPaise += x.cgstPaise;
      g.sgstPaise += x.sgstPaise;
      g.igstPaise += x.igstPaise;
      g.cessPaise += x.cessPaise;
    }
    taxSummary.push(...[...groups.values()].sort((a, b) => a.ratePercent - b.ratePercent || a.cessPercent - b.cessPercent));
  }

  return {
    version: TAX_ENGINE_VERSION,
    docType: regular ? 'INV' : 'BOS',
    heading: scheme === 'composition' ? COMPOSITION_HEADING : null,
    interState,
    placeOfSupplyStateCode: buyerStateCode || storeStateCode,
    lines: outLines,
    totals,
    taxSummary,
    warnings,
  };
}

module.exports = {
  TAX_ENGINE_VERSION,
  COMPOSITION_HEADING,
  NEAR_BOUNDARY_PAISE,
  ERROR_CODES,
  TaxEngineError,
  computeBill,
  checkUnitPrice,
  resolveRule,
};
