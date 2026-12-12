'use strict';

/**
 * Store.location: a store without coordinates must save (the 2dsphere index
 * refuses a Point without coordinates); with coordinates, $near finds it.
 */

jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const Store = require('../../src/models/Store');
const { startReplSet, stopReplSet, clear } = require('./helpers/replset');

beforeAll(() => startReplSet([Store]));
afterAll(() => stopReplSet());
beforeEach(() => clear([Store]));

test('a store without latitude/longitude saves, with no location field', async () => {
  const s = await Store.create({ name: 'No Position' });
  const raw = await Store.collection.findOne({ _id: s._id });
  expect(raw.location).toBeUndefined();
});

test('location: undefined (what createStore passes without lat/lon) saves', async () => {
  const s = await Store.create({ name: 'Undefined Position', location: undefined });
  expect((await Store.collection.findOne({ _id: s._id })).location).toBeUndefined();
});

test('an incomplete point is dropped instead of breaking the save', async () => {
  const a = await Store.create({ name: 'Type only', location: { type: 'Point' } });
  const b = await Store.create({ name: 'One coordinate', location: { type: 'Point', coordinates: [73.85] } });
  for (const s of [a, b]) expect((await Store.collection.findOne({ _id: s._id })).location).toBeUndefined();
});

test('with coordinates the point is stored (type filled in) and $near finds it', async () => {
  await Store.create({ name: 'Pune', location: { coordinates: [73.85, 18.52] } });
  await Store.create({ name: 'Nowhere' });
  const near = await Store.find({ location: { $near: { $geometry: { type: 'Point', coordinates: [73.86, 18.53] }, $maxDistance: 5000 } } }).lean();
  expect(near.map((s) => s.name)).toEqual(['Pune']);
  expect(near[0].location).toEqual({ type: 'Point', coordinates: [73.85, 18.52] });
});
