'use strict';

/**
 * WP-02 tax engine tests.
 *  1. Every case in tests/fixtures/tax_cases.json (the shared JS/Dart contract).
 *  2. Rule validation, resolveRule, checkUnitPrice and input errors not in the fixture.
 *  3. Property test (04 §7): 10,000 random carts keep the money invariants.
 */

const fixture = require('./fixtures/tax_cases.json');
const {
  computeBill, checkUnitPrice, resolveRule, TaxEngineError, ERROR_CODES,
  TAX_ENGINE_VERSION, COMPOSITION_HEADING,
} = require('../src/services/taxEngine');

/** Swap each line's rule code for the rule object, as a caller would. */
function hydrate(input) {
  return {
    ...input,
    lines: input.lines.map((l) => ({ ...l, rule: l.rule == null ? null : fixture.rules[l.rule] })),
  };
}

function errorCodeOf(fn) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TaxEngineError);
    return e.code;
  }
  throw new Error('expected a TaxEngineError');
}

const regularLine = (over = {}) => ({
  key: 'A', qty: 1, unitPricePaise: 99900, mrpPaise: 99900, rule: fixture.rules.GST_18, ...over,
});
const regularBill = (over = {}) => ({
  scheme: 'regular', storeStateCode: '29', buyerStateCode: null, roundOff: 'none', lines: [regularLine()], ...over,
});

describe('tax_cases.json fixture', () => {
  test('fixture is for this engine version and has the required cases', () => {
    expect(fixture.engineVersion).toBe(TAX_ENGINE_VERSION);
    const ids = fixture.cases.map((c) => c.id);
    for (const id of ['T1', 'T2', 'T3', 'T4', 'T4b', 'T4c', 'T4d', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10']) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(200); // 04 §4, 17
  });

  test.each(fixture.cases.map((c) => [c.id, c]))('%s', (_id, c) => {
    const input = hydrate(c.input);
    if (c.expectedError) {
      expect(errorCodeOf(() => computeBill(input))).toBe(c.expectedError);
    } else {
      expect(computeBill(input)).toEqual(c.expected);
    }
  });
});

describe('spec 04 worked examples, spelled out', () => {
  const run = (id) => computeBill(hydrate(fixture.cases.find((c) => c.id === id).input));

  test('T1: ₹999 shirt → 5%, taxable 951.43, CGST 23.78, SGST 23.79', () => {
    const [l] = run('T1').lines;
    expect([l.ratePercent, l.taxablePaise, l.cgstPaise, l.sgstPaise]).toEqual([5, 95143, 2378, 2379]);
  });

  test('T3: discount moves the line to 5% and warns', () => {
    const out = run('T3');
    expect(out.lines[0]).toMatchObject({ lineTotalPaise: 237915, ratePercent: 5, taxablePaise: 226586, taxPaise: 11329 });
    expect(out.warnings).toEqual(['SLAB_CHANGED_BY_DISCOUNT:8900000000035']);
  });

  test('T4b dead band → 18% with DEAD_BAND; T4c → 18% with no warning', () => {
    expect(run('T4b').lines[0].ratePercent).toBe(18);
    expect(run('T4b').warnings).toEqual(['DEAD_BAND:8900000000059']);
    expect(run('T4c').lines[0].ratePercent).toBe(18);
    expect(run('T4c').warnings).toEqual([]);
  });

  test('T4d BOGO: ₹1,500 per piece → 5% on both lines; bill = ₹3,000', () => {
    const out = run('T4d');
    expect(out.lines.map((l) => l.ratePercent)).toEqual([5, 5]);
    expect(out.totals.grandTotalPaise).toBe(300000);
  });

  test('T5: bill-discount shares 6662 / 3331 / 7', () => {
    expect(run('T5').lines.map((l) => l.billDiscountSharePaise)).toEqual([6662, 3331, 7]);
  });

  test('T6: composition → BOS with the Rule 5(1)(g) heading and no tax', () => {
    const out = run('T6');
    expect(out.docType).toBe('BOS');
    expect(out.heading).toBe(COMPOSITION_HEADING);
    expect(out.totals.taxPaise).toBe(0);
    expect(out.taxSummary).toEqual([]);
  });

  test('T8: round-off −49 → ₹1,234.00', () => {
    expect(run('T8').totals).toMatchObject({ roundOffPaise: -49, grandTotalPaise: 123400 });
  });

  test('T9: price at MRP → grand total equals MRP', () => {
    expect(run('T9').totals.grandTotalPaise).toBe(99900);
  });
});

describe('rule validation', () => {
  const slabRule = (slabs) => ({ code: 'X', type: 'slab_by_unit_value', slabs });

  test.each([
    ['unknown type', { code: 'X', type: 'weird' }],
    ['fixed without rate', { code: 'X', type: 'fixed' }],
    ['negative rate', { code: 'X', type: 'fixed', ratePercent: -1 }],
    ['three-decimal rate', { code: 'X', type: 'fixed', ratePercent: 0.125 }],
    ['slab rule without slabs', slabRule([])],
    ['no open-ended slab', slabRule([{ upToPaise: 100, ratePercent: 5 }, { upToPaise: 200, ratePercent: 18 }])],
    ['open-ended lower slab', slabRule([{ upToPaise: null, ratePercent: 5 }, { upToPaise: 200, ratePercent: 18 }])],
    ['limits fall as rates rise', slabRule([
      { upToPaise: 500, ratePercent: 5 }, { upToPaise: 100, ratePercent: 12 }, { upToPaise: null, ratePercent: 18 }])],
  ])('%s → TAX_RULE_INVALID', (_name, rule) => {
    expect(errorCodeOf(() => computeBill(regularBill({ lines: [regularLine({ rule })] }))))
      .toBe(ERROR_CODES.TAX_RULE_INVALID);
  });

  test('slabs given out of order are sorted by rate', () => {
    const rule = slabRule([{ upToPaise: null, ratePercent: 18 }, { upToPaise: 250000, ratePercent: 5 }]);
    const out = computeBill(regularBill({ lines: [regularLine({ rule })] }));
    expect(out.lines[0].ratePercent).toBe(5);
  });

  test('nil rule → 0% and the cess on the rule is ignored', () => {
    const out = computeBill(regularBill({ lines: [regularLine({ rule: { code: 'N', type: 'nil', cessPercent: 12 } })] }));
    expect(out.lines[0]).toMatchObject({ ratePercent: 0, cessPercent: 0, taxPaise: 0, taxablePaise: 99900 });
  });

  test('Mongoose-style rule without a code still works (ruleCode null)', () => {
    const out = computeBill(regularBill({ lines: [regularLine({ rule: { type: 'fixed', ratePercent: 5 } })] }));
    expect(out.lines[0].ruleCode).toBeNull();
  });
});

describe('input validation', () => {
  test.each([
    ['no input', undefined],
    ['bad scheme', regularBill({ scheme: 'sez' })],
    ['no store state', regularBill({ storeStateCode: '' })],
    ['bad buyer state', regularBill({ buyerStateCode: 27 })],
    ['bad round-off', regularBill({ roundOff: 'up' })],
    ['no lines', regularBill({ lines: [] })],
    ['line without key', regularBill({ lines: [regularLine({ key: '' })] })],
    ['duplicate keys', regularBill({ lines: [regularLine(), regularLine()] })],
    ['negative price', regularBill({ lines: [regularLine({ unitPricePaise: -1 })] })],
    ['fractional qty', regularBill({ lines: [regularLine({ qty: 1.5 })] })],
    ['negative mrp', regularBill({ lines: [regularLine({ mrpPaise: -5 })] })],
    ['negative line discount', regularBill({ lines: [regularLine({ lineDiscountPaise: -5 })] })],
    ['amount overflow', regularBill({ lines: [regularLine({ qty: 2 ** 40, unitPricePaise: 2 ** 20, mrpPaise: null })] })],
    ['bad percent', regularBill({ billDiscount: { percent: 'ten' } })],
    ['negative amount', regularBill({ billDiscount: { amountPaise: -1 } })],
    ['offer without lines', regularBill({ offers: [{ code: 'O', lineKeys: [], discountPaise: 1 }] })],
    ['offer null', regularBill({ offers: [null] })],
    ['offer duplicate key', regularBill({ offers: [{ code: 'O', lineKeys: ['A', 'A'], discountPaise: 1 }] })],
    ['offer unknown line', regularBill({ offers: [{ code: 'O', lineKeys: ['Z'], discountPaise: 1 }] })],
    ['offer bad amount', regularBill({ offers: [{ lineKeys: ['A'], discountPaise: 1.5 }] })],
  ])('%s → INVALID_INPUT', (_name, input) => {
    expect(errorCodeOf(() => computeBill(input))).toBe(ERROR_CODES.INVALID_INPUT);
  });

  test('errors carry the offending line key', () => {
    try {
      computeBill(regularBill({ lines: [regularLine({ key: 'SKU-9', unitPricePaise: 100001, mrpPaise: 100000 })] }));
    } catch (e) {
      expect(e.details).toEqual({ key: 'SKU-9' });
      return;
    }
    throw new Error('expected PRICE_ABOVE_MRP');
  });

  test('defaults: roundOff none, buyer null, no discounts', () => {
    const out = computeBill({ scheme: 'regular', storeStateCode: '29', lines: [regularLine()] });
    expect(out.totals).toMatchObject({ roundOffPaise: 0, discountPaise: 0, grandTotalPaise: 99900 });
    expect(out.placeOfSupplyStateCode).toBe('29');
    expect(out.interState).toBe(false);
  });

  test('empty billDiscount object means no discount', () => {
    expect(computeBill(regularBill({ billDiscount: {} })).totals.billDiscountPaise).toBe(0);
  });
});

describe('resolveRule', () => {
  const rules = [
    { code: 'APPAREL', effectiveFrom: '2017-06-30T18:30:00Z', effectiveTo: '2025-09-21T18:30:00Z', v: 'old' },
    { code: 'APPAREL', effectiveFrom: '2025-09-21T18:30:00Z', effectiveTo: null, v: 'new' },
    { code: 'OTHER', effectiveFrom: '2017-06-30T18:30:00Z', effectiveTo: null, v: 'other' },
    null,
  ];

  test('picks by half-open window', () => {
    expect(resolveRule(rules, 'APPAREL', new Date('2025-09-21T18:29:59.999Z')).v).toBe('old');
    expect(resolveRule(rules, 'APPAREL', new Date('2025-09-21T18:30:00Z')).v).toBe('new');
    expect(resolveRule(rules, 'APPAREL', '2026-12-07T10:00:00Z').v).toBe('new');
  });

  test('latest effectiveFrom wins when windows overlap', () => {
    const overlapping = [...rules, { code: 'APPAREL', effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: null, v: 'newest' }];
    expect(resolveRule(overlapping, 'APPAREL', '2026-12-07T10:00:00Z').v).toBe('newest');
  });

  test('null before the first rule, for an unknown code, or with no rules', () => {
    expect(resolveRule(rules, 'APPAREL', '2017-01-01T00:00:00Z')).toBeNull();
    expect(resolveRule(rules, 'NOPE', '2026-01-01T00:00:00Z')).toBeNull();
    expect(resolveRule(undefined, 'APPAREL', '2026-01-01T00:00:00Z')).toBeNull();
  });

  test('invalid date → INVALID_INPUT', () => {
    expect(errorCodeOf(() => resolveRule(rules, 'APPAREL', 'not a date'))).toBe(ERROR_CODES.INVALID_INPUT);
  });
});

describe('checkUnitPrice (product upload / edit)', () => {
  const apparel = fixture.rules.APPAREL_SLAB_2500;
  test.each([
    [99900, 5, []],
    [262000, 5, ['NEAR_SLAB_BOUNDARY']],
    [262501, 18, ['DEAD_BAND']],
    [295000, 18, ['DEAD_BAND']],
    [295001, 18, []],
  ])('₹%s → %s%% %j', (price, rate, warnings) => {
    expect(checkUnitPrice(apparel, price)).toEqual({ ratePercent: rate, warnings });
  });

  test('fixed rule and bad input', () => {
    expect(checkUnitPrice(fixture.rules.GST_18, 100)).toEqual({ ratePercent: 18, warnings: [] });
    expect(errorCodeOf(() => checkUnitPrice(apparel, -1))).toBe(ERROR_CODES.INVALID_INPUT);
    expect(errorCodeOf(() => checkUnitPrice(null, 100))).toBe(ERROR_CODES.PRODUCT_TAX_MISSING);
  });
});

describe('property test: 10,000 random carts (04 §7)', () => {
  // Small deterministic PRNG (mulberry32) so a failure is reproducible.
  function prng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rand = prng(20261207);
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = (arr) => arr[int(0, arr.length - 1)];
  const ruleCodes = Object.keys(fixture.rules);

  test('Σ lineTotal + roundOff = grand; taxable + tax = lineTotal; split adds up; never above MRP', () => {
    const failures = [];
    for (let n = 0; n < 10000; n += 1) {
      const lines = [];
      for (let k = 0, count = int(1, 8); k < count; k += 1) {
        const unit = pick([int(0, 1000), int(0, 600000), int(240000, 320000), int(0, 50000000)]);
        const qty = int(1, 12);
        lines.push({
          key: `K${k}`, qty, unitPricePaise: unit, mrpPaise: unit + int(0, 1000),
          lineDiscountPaise: rand() < 0.3 ? int(0, unit * qty) : 0, rule: fixture.rules[pick(ruleCodes)],
        });
      }
      const pool = lines.reduce((a, l) => a + l.qty * l.unitPricePaise - l.lineDiscountPaise, 0);
      const offers = lines.length > 1 && rand() < 0.3
        ? [{ code: 'O', lineKeys: ['K0', 'K1'], discountPaise: 0 }] : undefined;
      if (offers) {
        const two = lines.slice(0, 2).reduce((a, l) => a + l.qty * l.unitPricePaise - l.lineDiscountPaise, 0);
        offers[0].discountPaise = int(0, two);
      }
      const afterOffers = pool - (offers ? offers[0].discountPaise : 0);
      const billDiscount = pick([null, { percent: int(0, 10000) / 100 }, { amountPaise: int(0, afterOffers) }]);
      const input = {
        scheme: pick(['regular', 'regular', 'regular', 'composition', 'unregistered']),
        storeStateCode: '29',
        buyerStateCode: pick([null, null, '29', '27']),
        roundOff: pick(['none', 'nearest_rupee']),
        lines, offers, billDiscount,
      };
      if (input.scheme === 'composition' && input.buyerStateCode === '27') input.buyerStateCode = null;

      const out = computeBill(input);
      const bad = (why) => failures.push(`cart ${n}: ${why}`);
      const sumLines = out.lines.reduce((a, l) => a + l.lineTotalPaise, 0);
      if (sumLines + out.totals.roundOffPaise !== out.totals.grandTotalPaise) bad('grand total');
      if (Math.abs(out.totals.roundOffPaise) > 50) bad('round-off range');
      if (out.totals.grossPaise - out.totals.discountPaise !== sumLines) bad('discounts');
      for (const l of out.lines) {
        if (l.taxablePaise + l.taxPaise !== l.lineTotalPaise) bad(`${l.key} taxable + tax`);
        if (l.cgstPaise + l.sgstPaise + l.igstPaise + l.cessPaise !== l.taxPaise) bad(`${l.key} split`);
        if (l.lineTotalPaise > l.mrpPaise * l.qty) bad(`${l.key} above MRP`);
        if (l.taxablePaise < 0 || l.taxPaise < 0) bad(`${l.key} negative`);
        if (!Number.isSafeInteger(l.taxablePaise) || !Number.isSafeInteger(l.taxPaise)) bad(`${l.key} not integer`);
        if (out.interState ? l.cgstPaise + l.sgstPaise !== 0 : l.igstPaise !== 0) bad(`${l.key} wrong tax heads`);
      }
      const summaryTaxable = out.taxSummary.reduce((a, g) => a + g.taxablePaise, 0);
      if (out.docType === 'INV' ? summaryTaxable !== out.totals.taxablePaise : out.totals.taxPaise !== 0) bad('summary');
    }
    expect(failures).toEqual([]);
  });
});
