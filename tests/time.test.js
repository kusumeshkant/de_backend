'use strict';

const { businessDay, financialYear, istMidnightUtc, istParts, IST_OFFSET_MS } = require('../src/utils/time');

describe('utils/time (IST = UTC+05:30)', () => {
  test('offset', () => {
    expect(IST_OFFSET_MS).toBe(19800000);
  });

  test.each([
    ['2026-12-07T18:29:59.999Z', '2026-12-07'],
    ['2026-12-07T18:30:00.000Z', '2026-12-08'], // IST midnight
    ['2026-12-31T20:00:00Z', '2027-01-01'],
    ['2024-02-28T19:00:00Z', '2024-02-29'],
  ])('businessDay(%s) = %s', (iso, day) => {
    expect(businessDay(new Date(iso))).toBe(day);
  });

  test.each([
    ['2026-03-31T18:29:59Z', '2526'], // 31 Mar 23:59 IST → FY 2025-26
    ['2026-03-31T18:30:00Z', '2627'], // 1 Apr 00:00 IST → FY 2026-27
    ['2026-12-07T10:00:00Z', '2627'],
    ['2099-06-01T00:00:00Z', '9900'], // FY 2099-2100
  ])('financialYear(%s) = %s', (iso, fy) => {
    expect(financialYear(iso)).toBe(fy);
  });

  test('istMidnightUtc', () => {
    expect(istMidnightUtc('2025-09-22').toISOString()).toBe('2025-09-21T18:30:00.000Z');
    expect(businessDay(istMidnightUtc('2026-04-01'))).toBe('2026-04-01');
  });

  test.each([['2026-13-01'], ['2026-02-30'], ['7 Dec 2026'], ['']])('istMidnightUtc rejects %p', (day) => {
    expect(() => istMidnightUtc(day)).toThrow(TypeError);
  });

  test('istParts and invalid dates', () => {
    expect(istParts(Date.UTC(2026, 0, 1, 0, 0))).toEqual({ year: 2026, month: 1, day: 1 });
    expect(() => businessDay('nope')).toThrow(TypeError);
  });
});
