'use strict';

/**
 * WP-06: series allocation is atomic and transactional (POS-INV-002/003/009).
 * Real MongoDB replica set (in memory).
 */

jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mongoose = require('mongoose');
const DocumentSeries = require('../../src/models/DocumentSeries');
const { withTransaction } = require('../../src/db/transaction');
const seriesService = require('../../src/services/seriesService');
const { startReplSet, stopReplSet, clear } = require('./helpers/replset');

const STORE = new mongoose.Types.ObjectId();
const OTHER_STORE = new mongoose.Types.ObjectId();
const FY = '2627';

beforeAll(() => startReplSet([DocumentSeries]));
afterAll(() => stopReplSet());
beforeEach(() => clear([DocumentSeries]));

const allocateOne = (p = {}) => withTransaction((session) => seriesService.allocate(session, {
  storeId: STORE, deviceId: null, docType: 'INV', fy: FY, prefix: 'W', ...p,
}));

test('200 parallel allocations on a NEW series: 1..200, no gap, no duplicate', async () => {
  const results = await Promise.all(Array.from({ length: 200 }, () => allocateOne()));
  const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
  expect(seqs).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
  expect(new Set(results.map((r) => r.number)).size).toBe(200);
  expect(results.find((r) => r.seq === 123).number).toBe('WI/2627/000123');
  const doc = await DocumentSeries.findOne({ storeId: STORE }).lean();
  expect(doc).toEqual(expect.objectContaining({ next: 200, prefix: 'W', deviceId: null }));
  expect(await DocumentSeries.countDocuments({})).toBe(1);
});

test('a failure after allocation rolls the number back (no number burnt)', async () => {
  await allocateOne();
  await expect(withTransaction(async (session) => {
    await seriesService.allocate(session, { storeId: STORE, docType: 'INV', fy: FY, prefix: 'W' });
    throw new Error('bill failed after the number was taken');
  })).rejects.toThrow('bill failed');
  expect((await allocateOne()).number).toBe('WI/2627/000002');
});

test('separate counters per device, doc type, financial year and store', async () => {
  const dev1 = new mongoose.Types.ObjectId();
  const dev2 = new mongoose.Types.ObjectId();
  const out = await Promise.all([
    allocateOne({ deviceId: dev1, prefix: 'C1' }),
    allocateOne({ deviceId: dev1, prefix: 'C1' }),
    allocateOne({ deviceId: dev2, prefix: 'C2' }),
    allocateOne({ docType: 'BOS' }),
    allocateOne({ fy: '2728' }),
    allocateOne({ storeId: OTHER_STORE }),
  ]);
  expect(out.map((r) => r.number).sort()).toEqual([
    'C1I/2627/000001', 'C1I/2627/000002', 'C2I/2627/000001', 'WB/2627/000001', 'WI/2627/000001', 'WI/2728/000001',
  ].sort());
});

test('a series keeps its prefix: a different prefix for the same counter is refused', async () => {
  const dev = new mongoose.Types.ObjectId();
  await allocateOne({ deviceId: dev, prefix: 'C3' });
  await expect(allocateOne({ deviceId: dev, prefix: 'C4' })).rejects.toMatchObject({ code: 'SERIES_CONFLICT' });
});

test('allocate refuses to run outside a transaction', async () => {
  await expect(seriesService.allocate(null, { storeId: STORE, docType: 'INV', fy: FY, prefix: 'W' }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
});
