'use strict';

/**
 * WP-07 audit trail (11 POS-SEC-010/011/014): canonical JSON, per-store hash
 * chain, concurrency, tamper detection, append-only model, verify job.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/AuditEvent', () => require('./helpers/memoryModel').createModel({
  name: 'AuditEvent',
  unique: [(d) => `${d.storeId}|${d.seq}`],
}));

const mongoose = require('mongoose');
const AuditEvent = require('../src/models/AuditEvent');
const auditService = require('../src/services/auditService');
const { verifyAll } = require('../src/jobs/verifyAuditChain');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const cashier = { _id: 'u-cashier', roles: ['customer', 'staff', 'cashier'], storeId: STORE_A };

beforeEach(() => AuditEvent.reset());

describe('canonicalJSON', () => {
  const { canonicalJSON } = auditService;

  test('sorts keys at every level and drops undefined members', () => {
    expect(canonicalJSON({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } }))
      .toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });

  test('ObjectId and its hex string serialise the same; Dates as ISO', () => {
    const id = new mongoose.Types.ObjectId('0123456789abcdef01234567');
    expect(canonicalJSON({ id })).toBe(canonicalJSON({ id: '0123456789abcdef01234567' }));
    expect(canonicalJSON(new Date('2026-12-10T10:00:00Z'))).toBe('"2026-12-10T10:00:00.000Z"');
  });

  test('null, undefined, booleans, arrays with holes', () => {
    expect(canonicalJSON(null)).toBe('null');
    expect(canonicalJSON(undefined)).toBe('null');
    expect(canonicalJSON([true, undefined, 'x'])).toBe('[true,null,"x"]');
  });

  test('refuses values that would not round-trip', () => {
    expect(() => canonicalJSON({ n: NaN })).toThrow('non-finite');
    expect(() => canonicalJSON(Buffer.from('x'))).toThrow('Buffer');
    expect(() => canonicalJSON(() => 1)).toThrow('unsupported');
  });
});

describe('record: per-store hash chain', () => {
  test('seq starts at 1 with the genesis hash, then links', async () => {
    const e1 = await auditService.record({ storeId: STORE_A, action: 'device.pair', actor: cashier, data: { seriesPrefix: 'C1' } });
    const e2 = await auditService.record({ storeId: STORE_A, action: 'device.revoke' });
    expect(e1).toMatchObject({ seq: 1, prevHash: auditService.GENESIS_HASH, actorRole: 'cashier', actorId: 'u-cashier' });
    expect(e2).toMatchObject({ seq: 2, prevHash: e1.hash, actorId: null, actorRole: null });
    expect(e1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(e2.hash).toBe(auditService.computeHash(e1.hash, e2));
  });

  test('stores have independent chains', async () => {
    await auditService.record({ storeId: STORE_A, action: 'x' });
    const b1 = await auditService.record({ storeId: STORE_B, action: 'x' });
    expect(b1).toMatchObject({ seq: 1, prevHash: auditService.GENESIS_HASH });
  });

  test('12 concurrent writers on one store: seq 1..12, no gap, chain verifies', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => auditService.record({ storeId: STORE_A, action: 'x', data: { i } })));
    expect(AuditEvent.rows.map((r) => r.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: true, count: 12, lastSeq: 12 });
  });

  test('inside a transaction a seq collision is labelled TransientTransactionError, not retried here', async () => {
    await auditService.record({ storeId: STORE_A, action: 'x' });
    // The transaction's snapshot does not see seq 1 yet, so it also picks seq 1.
    AuditEvent.findOne.mockImplementationOnce(() => ({
      sort() { return this; }, select() { return this; }, session() { return this; },
      lean: async () => null,
    }));
    AuditEvent.findOne.mockClear();
    const err = await auditService.record({ storeId: STORE_A, action: 'y' }, { session: { id: 's1' } }).catch((e) => e);
    expect(err).toMatchObject({ code: 11000 });
    expect(err.hasErrorLabel('TransientTransactionError')).toBe(true);
    expect(AuditEvent.findOne).toHaveBeenCalledTimes(1);
    expect(AuditEvent.rows).toHaveLength(1);
  });

  test('outside a transaction a non-duplicate error is not retried', async () => {
    AuditEvent.findOne.mockImplementationOnce(() => { throw new Error('db down'); });
    await expect(auditService.record({ storeId: STORE_A, action: 'x' })).rejects.toThrow('db down');
  });

  test('input checks: storeId, action, data size', async () => {
    await expect(auditService.record({ action: 'x' })).rejects.toThrow('storeId is required');
    await expect(auditService.record({ storeId: STORE_A })).rejects.toThrow('action is required');
    await expect(auditService.record({ storeId: STORE_A, action: 'x', data: { blob: 'a'.repeat(3000) } }))
      .rejects.toThrow('data over 2048 bytes');
  });

  test('primaryRole picks the most privileged role', () => {
    expect(auditService.primaryRole({ roles: ['staff', 'manager', 'customer'] })).toBe('manager');
    expect(auditService.primaryRole({ roles: ['admin', 'platform_admin'] })).toBe('platform_admin');
    expect(auditService.primaryRole({ roles: [] })).toBeNull();
    expect(auditService.primaryRole(null)).toBeNull();
  });

  test('re-exports the product-change helpers of auditLogService', () => {
    expect(typeof auditService.logProductCreate).toBe('function');
  });
});

describe('verifyChain: tamper detection (11 §5 acceptance)', () => {
  beforeEach(async () => {
    for (let i = 1; i <= 6; i += 1) {
      await auditService.record({ storeId: STORE_A, action: 'invoice.issue', actor: cashier, data: { amountPaise: i * 1000 } });
    }
  });
  const row = (seq) => AuditEvent.rows.find((r) => r.storeId === STORE_A && r.seq === seq);

  test('untouched chain verifies', async () => {
    await expect(auditService.verifyChain(STORE_A)).resolves.toEqual({ ok: true, count: 6, lastSeq: 6, brokenAtSeq: null, reason: null });
  });

  test('editing one event in the database is reported at that seq', async () => {
    row(4).data.amountPaise = 1;
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: false, brokenAtSeq: 4, count: 3, reason: expect.stringMatching(/hash/) });
  });

  test('editing an event and re-hashing it is still caught at the next seq', async () => {
    const r = row(4);
    r.data.amountPaise = 1;
    r.hash = auditService.computeHash(r.prevHash, r);
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: false, brokenAtSeq: 5, reason: expect.stringMatching(/prevHash/) });
  });

  test('deleting an event is reported as a missing seq', async () => {
    AuditEvent.rows.splice(AuditEvent.rows.indexOf(row(3)), 1);
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: false, brokenAtSeq: 3, reason: 'missing seq 3 (next is 4)' });
  });

  test('changing the time of an event is caught (at is hashed)', async () => {
    row(2).at = new Date('2020-01-01');
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: false, brokenAtSeq: 2 });
  });

  test('empty store verifies as ok with 0 events', async () => {
    await expect(auditService.verifyChain(STORE_B)).resolves.toMatchObject({ ok: true, count: 0, lastSeq: 0 });
  });

  test('verify job: reports every store, alerts on the broken one', async () => {
    await auditService.record({ storeId: STORE_B, action: 'x' });
    row(2).action = 'invoice.cancel';
    const log = jest.fn();
    const res = await verifyAll({ AuditEvent, auditService, log });
    expect(res).toEqual({ stores: 2, broken: [{ storeId: STORE_A, brokenAtSeq: 2, reason: expect.any(String) }] });
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('ALERT store=00000000000000000000000a broken at seq 2'));
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining(`store=${STORE_B} ok events=1`));
  });

  test('verify job: one named store', async () => {
    await expect(verifyAll({ AuditEvent, auditService, storeIds: [STORE_A] })).resolves.toEqual({ stores: 1, broken: [] });
  });
});

describe('AuditEvent model is append-only (real schema, no database)', () => {
  const RealAuditEvent = jest.requireActual('../src/models/AuditEvent');

  test.each([
    ['updateOne', (M) => M.updateOne({}, { $set: { action: 'x' } })],
    ['updateMany', (M) => M.updateMany({}, { $set: { action: 'x' } })],
    ['findOneAndUpdate', (M) => M.findOneAndUpdate({}, { $set: { action: 'x' } })],
    ['replaceOne', (M) => M.replaceOne({}, {})],
    ['deleteOne', (M) => M.deleteOne({})],
    ['deleteMany', (M) => M.deleteMany({})],
    ['findOneAndDelete', (M) => M.findOneAndDelete({})],
  ])('%s is refused', async (_, op) => {
    await expect(op(RealAuditEvent).exec()).rejects.toThrow('append-only');
  });

  test('save() of an existing event is refused', async () => {
    const doc = RealAuditEvent.hydrate({ _id: new mongoose.Types.ObjectId(), storeId: new mongoose.Types.ObjectId(),
      seq: 1, at: new Date(), action: 'x', prevHash: 'p', hash: 'h' });
    doc.action = 'y';
    await expect(doc.save()).rejects.toThrow('append-only');
  });

  test('unique (storeId, seq) index; no TTL', () => {
    const idx = RealAuditEvent.schema.indexes();
    expect(idx).toContainEqual([{ storeId: 1, seq: 1 }, expect.objectContaining({ unique: true })]);
    expect(idx.some(([, o]) => o.expireAfterSeconds != null)).toBe(false);
  });
});
