'use strict';

/**
 * TaxRule model validation (no database: validateSync / validate only) and
 * the M03 seed migration with a fake model.
 */

const TaxRule = require('../src/models/TaxRule');
const { RULES, planSeed, run, fingerprint } = require('../src/scripts/migrations/003_seed_tax_rules');
const { resolveRule, computeBill } = require('../src/services/taxEngine');

const base = { code: 'X', effectiveFrom: new Date('2025-09-21T18:30:00Z') };

describe('TaxRule model', () => {
  test('every seed rule passes schema validation', async () => {
    for (const r of RULES) {
      await expect(new TaxRule(r).validate()).resolves.toBeUndefined();
    }
  });

  test.each([
    ['fixed without rate', { ...base, type: 'fixed' }],
    ['slab rule with one slab', { ...base, type: 'slab_by_unit_value', slabs: [{ upToPaise: null, ratePercent: 5 }] }],
    ['slab rule, no open-ended top', { ...base, type: 'slab_by_unit_value',
      slabs: [{ upToPaise: 100, ratePercent: 5 }, { upToPaise: 200, ratePercent: 18 }] }],
    ['slab rule, open-ended lower slab', { ...base, type: 'slab_by_unit_value',
      slabs: [{ upToPaise: null, ratePercent: 5 }, { upToPaise: 200, ratePercent: 18 }] }],
    ['effectiveTo before effectiveFrom', { ...base, type: 'fixed', ratePercent: 5, effectiveTo: new Date('2020-01-01') }],
    ['fractional paise limit', { ...base, type: 'slab_by_unit_value',
      slabs: [{ upToPaise: 100.5, ratePercent: 5 }, { upToPaise: null, ratePercent: 18 }] }],
    ['unknown type', { ...base, type: 'weird' }],
    ['other slab basis', { ...base, type: 'fixed', ratePercent: 5, slabBasis: 'sale_value_incl_tax' }],
  ])('rejects %s', async (_name, doc) => {
    await expect(new TaxRule(doc).validate()).rejects.toThrow();
  });

  test('unique index on (code, effectiveFrom)', () => {
    const idx = TaxRule.schema.indexes().find(([fields]) => fields.code === 1);
    expect(idx).toEqual([{ code: 1, effectiveFrom: -1 }, expect.objectContaining({ unique: true })]);
  });

  test('findEffective builds the half-open window query, latest first', () => {
    const lean = jest.fn().mockResolvedValue('doc');
    const sort = jest.fn(() => ({ lean }));
    const spy = jest.spyOn(TaxRule, 'findOne').mockReturnValue({ sort });
    const at = new Date('2026-12-07T00:00:00Z');
    return TaxRule.findEffective('GST_5', at).then((doc) => {
      expect(doc).toBe('doc');
      expect(spy).toHaveBeenCalledWith({
        code: 'GST_5', effectiveFrom: { $lte: at }, $or: [{ effectiveTo: null }, { effectiveTo: { $gt: at } }],
      });
      expect(sort).toHaveBeenCalledWith({ effectiveFrom: -1 });
      spy.mockRestore();
    });
  });
});

describe('M03 seed data', () => {
  test('codes from 02 §2.1 are present, (code, effectiveFrom) unique', () => {
    const codes = new Set(RULES.map((r) => r.code));
    for (const c of ['GST_0', 'GST_3', 'GST_5', 'GST_18', 'GST_40', 'APPAREL_SLAB_2500', 'FOOTWEAR_SLAB_2500',
      'APPAREL_SLAB_1000', 'FOOTWEAR_SLAB_1000', 'EXEMPT']) {
      expect(codes).toContain(c);
    }
    const keys = RULES.map((r) => `${r.code}@${r.effectiveFrom.toISOString()}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('apparel switches from the ₹1,000 rule to the ₹2,500 rule at IST midnight 22 Sep 2025', () => {
    const before = new Date('2025-09-21T18:29:59Z');
    const after = new Date('2025-09-21T18:30:00Z');
    expect(resolveRule(RULES, 'APPAREL_SLAB_1000', before)).not.toBeNull();
    expect(resolveRule(RULES, 'APPAREL_SLAB_1000', after)).toBeNull();
    expect(resolveRule(RULES, 'APPAREL_SLAB_2500', before)).toBeNull();
    expect(resolveRule(RULES, 'APPAREL_SLAB_2500', after)).not.toBeNull();
    expect(resolveRule(RULES, 'GST_12', after)).toBeNull();
    expect(resolveRule(RULES, 'GST_40', after).ratePercent).toBe(40);
  });

  test('seed rules match the fixture rules the engine is tested with', () => {
    const fixture = require('./fixtures/tax_cases.json');
    for (const r of RULES) {
      const f = fixture.rules[r.code];
      expect(f).toBeDefined();
      expect(f.type).toBe(r.type);
      if (r.type === 'fixed') expect(f.ratePercent).toBe(r.ratePercent);
      if (r.slabs) expect(f.slabs).toEqual(r.slabs);
    }
  });

  test('every seed rule prices a bill', () => {
    for (const r of RULES) {
      const out = computeBill({ scheme: 'regular', storeStateCode: '29', lines: [
        { key: 'A', qty: 1, unitPricePaise: 99900, mrpPaise: 99900, rule: r }] });
      expect(out.totals.grandTotalPaise).toBe(99900);
    }
  });
});

describe('M03 planSeed / run', () => {
  test('empty database → insert everything', () => {
    const plan = planSeed([]);
    expect(plan.insert).toHaveLength(RULES.length);
    expect(plan.same).toHaveLength(0);
  });

  test('re-run is a no-op; a changed rule is reported, not overwritten', () => {
    const existing = RULES.map((r) => ({ ...r, _id: 'x' }));
    existing[0] = { ...existing[0], ratePercent: 99 };
    const plan = planSeed(existing);
    expect(plan.insert).toHaveLength(0);
    expect(plan.same).toHaveLength(RULES.length - 1);
    expect(plan.differs).toHaveLength(1);
  });

  test('fingerprint ignores ids and timestamps, sees effectiveTo and slabs', () => {
    const r = RULES.find((x) => x.code === 'APPAREL_SLAB_2500');
    expect(fingerprint({ ...r, _id: 1, createdAt: new Date() })).toBe(fingerprint(r));
    expect(fingerprint({ ...r, effectiveTo: new Date() })).not.toBe(fingerprint(r));
    expect(fingerprint({ ...r, slabs: [{ upToPaise: 1, ratePercent: 5 }] })).not.toBe(fingerprint(r));
  });

  function fakeModel(existing) {
    return {
      find: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(existing) })),
      insertMany: jest.fn().mockResolvedValue([]),
    };
  }

  test('dry run (default) writes nothing', async () => {
    const model = fakeModel([]);
    const log = jest.fn();
    const plan = await run({ apply: false, TaxRule: model, log });
    expect(plan.insert).toHaveLength(RULES.length);
    expect(model.insertMany).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toMatch(/DRY RUN: nothing written/);
  });

  test('--apply inserts only the missing rules', async () => {
    const model = fakeModel(RULES.slice(1));
    const log = jest.fn();
    await run({ apply: true, TaxRule: model, log });
    expect(model.insertMany).toHaveBeenCalledTimes(1);
    expect(model.insertMany.mock.calls[0][0]).toHaveLength(1);
    expect(model.insertMany.mock.calls[0][0][0].code).toBe(RULES[0].code);
  });

  test('--apply with nothing missing does not call insertMany', async () => {
    const existing = RULES.map((r) => ({ ...r }));
    existing[1] = { ...existing[1], ratePercent: 7 };
    const model = fakeModel(existing);
    const log = jest.fn();
    await run({ apply: true, TaxRule: model, log });
    expect(model.insertMany).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toMatch(/DIFFERS/);
  });

  test('the CLI defaults to dry run: only --apply writes', () => {
    const src = require('fs').readFileSync(require.resolve('../src/scripts/migrations/003_seed_tax_rules.js'), 'utf8');
    expect(src).toMatch(/const apply = argv\.includes\('--apply'\) && !argv\.includes\('--dry-run'\)/);
  });
});
