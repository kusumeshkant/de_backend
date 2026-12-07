'use strict';

const {
  MoneyError, assertInt, assertNonNegInt, divRoundHalfUp, toPaise, fromPaise, formatPaise,
  allocateProportionally, roundToRupee, percentToBasisPoints,
} = require('../src/utils/money');

describe('toPaise', () => {
  test.each([
    ['999', 99900], ['999.5', 99950], ['0.29', 29], ['0.01', 1], ['.5', 50], ['12.', 1200],
    ['1.005', 101], ['1.004', 100], ['-12.34', -1234], [' 7.10 ', 710], ['-0', 0],
    [0.29, 29], [1.1, 110], [2379.15, 237915], [999, 99900], [-0.5, -50],
  ])('%p → %p', (input, paise) => {
    expect(toPaise(input)).toBe(paise);
  });

  test.each([['abc'], [''], ['.'], ['1.2.3'], [NaN], [Infinity], [null], [{}], ['99999999999999999999']])(
    'rejects %p', (input) => {
      expect(() => toPaise(input)).toThrow(MoneyError);
    },
  );
});

describe('fromPaise / formatPaise', () => {
  test('fromPaise', () => {
    expect(fromPaise(95143)).toBe(951.43);
    expect(() => fromPaise(1.5)).toThrow(MoneyError);
  });
  test.each([[95143, '951.43'], [5, '0.05'], [0, '0.00'], [-49, '-0.49'], [-12345, '-123.45']])(
    '%p → %p', (paise, text) => expect(formatPaise(paise)).toBe(text),
  );
});

describe('divRoundHalfUp', () => {
  test.each([
    [99900 * 100, 105, 95143],   // T1 taxable
    [5, 2, 3], [4, 2, 2], [7, 2, 4], [1, 3, 0], [2, 3, 1],
    [-5, 2, -3], [5, -2, -3], [-5, -2, 3], [0, 7, 0],
  ])('%p / %p → %p', (n, d, q) => expect(divRoundHalfUp(n, d)).toBe(q));

  test('BigInt arguments and huge products', () => {
    expect(divRoundHalfUp(10n ** 18n + 1n, 10n ** 9n)).toBe(10 ** 9);
  });

  test('rejects zero divisor and non-integers', () => {
    expect(() => divRoundHalfUp(1, 0)).toThrow('division by zero');
    expect(() => divRoundHalfUp(1.5, 2)).toThrow(MoneyError);
  });
});

describe('allocateProportionally', () => {
  test('04 T5: 10000 over 100000/50000/100 → 6662/3331/7', () => {
    expect(allocateProportionally(10000, [100000, 50000, 100])).toEqual([6662, 3331, 7]);
  });

  test('ties go to the earlier index', () => {
    expect(allocateProportionally(1, [1, 1, 1])).toEqual([1, 0, 0]);
    expect(allocateProportionally(2, [1, 1, 1])).toEqual([1, 1, 0]);
  });

  test('zero weights get zero; all-zero weights with zero total', () => {
    expect(allocateProportionally(100, [0, 50, 0, 50])).toEqual([0, 50, 0, 50]);
    expect(allocateProportionally(0, [0, 0])).toEqual([0, 0]);
    expect(allocateProportionally(0, [])).toEqual([]);
  });

  test('exact for values whose product exceeds 2^53', () => {
    const shares = allocateProportionally(9e15, [3e15, 3e15, 3e15 + 1]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(9e15);
  });

  test('random allocations always sum to the total and never go negative', () => {
    let seed = 7;
    const r = (max) => { seed = (seed * 48271) % 2147483647; return seed % (max + 1); };
    for (let i = 0; i < 2000; i += 1) {
      const weights = Array.from({ length: 1 + r(9) }, () => r(1000000));
      const sum = weights.reduce((a, b) => a + b, 0);
      const total = sum === 0 ? 0 : r(sum);
      const shares = allocateProportionally(total, weights);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
      shares.forEach((s, k) => {
        expect(s).toBeGreaterThanOrEqual(0);
        if (sum > 0) expect(Math.abs(s - (total * weights[k]) / sum)).toBeLessThan(1);
      });
    }
  });

  test.each([
    ['negative total', -1, [1]],
    ['fractional total', 1.5, [1]],
    ['weights not an array', 1, 'x'],
    ['negative weight', 1, [1, -1]],
    ['non-zero over no weights', 1, []],
    ['non-zero over zero weights', 1, [0, 0]],
  ])('rejects %s', (_n, total, weights) => {
    expect(() => allocateProportionally(total, weights)).toThrow(MoneyError);
  });
});

describe('roundToRupee', () => {
  test.each([[123449, 123400], [123450, 123500], [123400, 123400], [49, 0], [50, 100], [0, 0], [-149, -100], [-150, -200]])(
    '%p → %p', (p, r) => expect(roundToRupee(p)).toBe(r),
  );
});

describe('percentToBasisPoints', () => {
  test.each([[5, 500], [18, 1800], [0.25, 25], [12.5, 1250], [33.33, 3333], [0, 0], [0.29, 29]])(
    '%p → %p', (p, bp) => expect(percentToBasisPoints(p)).toBe(bp),
  );
  test.each([[-1], [0.125], [NaN], ['5'], [Infinity]])('rejects %p', (p) => {
    expect(() => percentToBasisPoints(p)).toThrow(MoneyError);
  });
});

describe('assertInt / assertNonNegInt', () => {
  test('pass-through and errors', () => {
    expect(assertInt(-3)).toBe(-3);
    expect(assertNonNegInt(0)).toBe(0);
    expect(() => assertInt(2 ** 53)).toThrow(MoneyError);
    expect(() => assertNonNegInt(-1, 'x')).toThrow('x must not be negative');
  });
  test('MoneyError has a code', () => {
    expect(new MoneyError('m').code).toBe('INVALID_AMOUNT');
  });
});
