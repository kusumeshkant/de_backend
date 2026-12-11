'use strict';

/**
 * WP-07 device pairing (11 POS-SEC-007…009, checklist 1.29): pairing code,
 * one-time token, store binding, revoke, prefix allocation, audit.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/Device', () => require('./helpers/memoryModel').createModel({
  name: 'Device',
  unique: [(d) => `${d.storeId}|${d.seriesPrefix}`, (d) => d.tokenHash || null, (d) => d.pairingCodeHash || null],
}));
jest.mock('../src/models/AuditEvent', () => require('./helpers/memoryModel').createModel({
  name: 'AuditEvent',
  unique: [(d) => `${d.storeId}|${d.seq}`],
}));

const crypto = require('crypto');
const Device = require('../src/models/Device');
const AuditEvent = require('../src/models/AuditEvent');
const deviceService = require('../src/services/deviceService');
const auditService = require('../src/services/auditService');
const guards = require('../src/utils/guards');
const { POS_SECURITY } = require('../src/constants/pos');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const adminA = { _id: 'u-admin-a', roles: ['admin'], storeId: STORE_A };
const cashierA = { _id: 'u-cashier-a', roles: ['staff', 'cashier'], storeId: STORE_A };
const staffB = { _id: 'u-staff-b', roles: ['staff'], storeId: STORE_B };
const customer = { _id: 'u-cust', roles: ['customer'], storeId: null };
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ctx = (token) => ({ req: { headers: { 'x-dq-device': token } } });

beforeEach(() => {
  Device.reset();
  AuditEvent.reset();
});

const newCode = (name = 'Counter 1', platform = 'pwa_desktop') =>
  deviceService.createPairingCode({ admin: adminA, storeId: STORE_A, name, platform });

describe('createPairingCode', () => {
  test('8-character code from the unambiguous alphabet, valid 10 min, only its hash stored', async () => {
    const before = Date.now();
    const { device, code, expiresAt } = await newCode();
    expect(code).toMatch(new RegExp(`^[${POS_SECURITY.PAIRING_CODE_ALPHABET}]{8}$`));
    expect(expiresAt.getTime() - before).toBeGreaterThanOrEqual(POS_SECURITY.PAIRING_CODE_TTL_MS - 50);
    expect(expiresAt.getTime() - before).toBeLessThanOrEqual(POS_SECURITY.PAIRING_CODE_TTL_MS + 1000);
    expect(device).toMatchObject({ seriesPrefix: 'C1', name: 'Counter 1', platform: 'pwa_desktop', paired: false, revoked: false });
    expect(device.pairingCodeHash).toBeUndefined();
    const row = Device.rows[0];
    expect(row.pairingCodeHash).toBe(sha256(code));
    expect(JSON.stringify(row)).not.toContain(code);
  });

  test('prefixes C1, C2, C3 in order; a revoked or paired prefix is never reused', async () => {
    const a = await newCode('A');
    const b = await newCode('B');
    await deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: a.device._id });
    const c = await newCode('C');
    expect([a.device.seriesPrefix, b.device.seriesPrefix, c.device.seriesPrefix]).toEqual(['C1', 'C2', 'C3']);
  });

  test('a never-paired slot whose code expired is reused (its prefix never billed)', async () => {
    const first = await newCode('Old name');
    Device.rows[0].pairingCodeExpiresAt = new Date(Date.now() - 1000);
    const again = await newCode('New name', 'pwa_mobile');
    expect(again.device._id).toBe(first.device._id);
    expect(again.device).toMatchObject({ seriesPrefix: 'C1', name: 'New name', platform: 'pwa_mobile' });
    expect(again.code).not.toBe(first.code);
    expect(Device.rows).toHaveLength(1);
  });

  test('stores number their counters independently', async () => {
    await newCode();
    const b = await deviceService.createPairingCode({ admin: { ...adminA, storeId: STORE_B }, storeId: STORE_B, name: 'X', platform: 'android_app' });
    expect(b.device.seriesPrefix).toBe('C1');
  });

  test('all 99 prefixes used → DEVICE_LIMIT_REACHED', async () => {
    Device.reset(Array.from({ length: 99 }, (_, i) => ({ storeId: STORE_A, seriesPrefix: `C${i + 1}`, tokenHash: `h${i}`, revokedAt: null })));
    await expect(newCode()).rejects.toMatchObject({ extensions: { code: 'DEVICE_LIMIT_REACHED' } });
  });

  test('a prefix race (duplicate key) is retried', async () => {
    Device.create.mockImplementationOnce(async () => { throw Object.assign(new Error('E11000'), { code: 11000 }); });
    await expect(newCode()).resolves.toMatchObject({ device: { seriesPrefix: 'C1' } });
  });

  test.each([
    ['', 'pwa_desktop'],
    ['x'.repeat(41), 'pwa_desktop'],
    ['Counter', 'ios_app'],
    [undefined, 'pwa_desktop'],
  ])('bad input name=%p platform=%p → BAD_USER_INPUT', async (name, platform) => {
    await expect(deviceService.createPairingCode({ admin: adminA, storeId: STORE_A, name, platform }))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  test('nextFreePrefix fills gaps', () => {
    expect(deviceService.nextFreePrefix(['C1', 'C3'])).toBe('C2');
    expect(deviceService.nextFreePrefix([])).toBe('C1');
  });
});

describe('pairDevice', () => {
  test('returns the token once; stores only its hash; the counter then passes requireDevice', async () => {
    const { code } = await newCode();
    const { device, deviceToken } = await deviceService.pairDevice({
      user: cashierA, code, userAgent: 'Chrome 140', storagePersisted: true, appVersion: '1.9.0',
    });
    expect(deviceToken).toMatch(/^dqd_[A-Za-z0-9_-]{43}$/);
    expect(device).toMatchObject({ paired: true, revoked: false, userAgent: 'Chrome 140', storagePersisted: true, appVersion: '1.9.0' });
    expect(device.tokenHash).toBeUndefined();
    const row = Device.rows[0];
    expect(row.tokenHash).toBe(sha256(deviceToken));
    expect(row).toMatchObject({ pairingCodeHash: null, pairingCodeExpiresAt: null, pairedBy: 'u-cashier-a' });
    await expect(guards.requireDevice(ctx(deviceToken), STORE_A)).resolves.toMatchObject({ seriesPrefix: 'C1' });
  });

  test('code is case- and dash-tolerant ("abcd-efgh")', async () => {
    const { code } = await newCode();
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`;
    await expect(deviceService.pairDevice({ user: cashierA, code: typed })).resolves.toHaveProperty('deviceToken');
  });

  test('single use: the same code a second time → PAIRING_CODE_INVALID', async () => {
    const { code } = await newCode();
    await deviceService.pairDevice({ user: cashierA, code });
    await expect(deviceService.pairDevice({ user: cashierA, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
  });

  test('two counters racing on one code: exactly one wins', async () => {
    const { code } = await newCode();
    const results = await Promise.allSettled([
      deviceService.pairDevice({ user: cashierA, code }),
      deviceService.pairDevice({ user: cashierA, code }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  test('expired code → PAIRING_CODE_INVALID', async () => {
    const { code } = await newCode();
    Device.rows[0].pairingCodeExpiresAt = new Date(Date.now() - 1);
    await expect(deviceService.pairDevice({ user: cashierA, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
  });

  test('cross-store: staff of B cannot pair a code made for A', async () => {
    const { code } = await newCode();
    await expect(deviceService.pairDevice({ user: staffB, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
    expect(Device.rows[0].tokenHash).toBeFalsy();   // still unpaired
  });

  test('a customer (no store) cannot pair', async () => {
    const { code } = await newCode();
    await expect(deviceService.pairDevice({ user: customer, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
  });

  test('a customer account carrying a storeId is refused as non-staff', async () => {
    const { code } = await newCode();
    await expect(deviceService.pairDevice({ user: { ...customer, storeId: STORE_A }, code }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('a revoked pending slot cannot be paired', async () => {
    const { device, code } = await newCode();
    await deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: device._id });
    await expect(deviceService.pairDevice({ user: cashierA, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
  });

  test.each([[null], [''], ['SHORT'], ['ABCDEFG0'], [12345678]])('malformed code %p → PAIRING_CODE_INVALID', async (code) => {
    await expect(deviceService.pairDevice({ user: cashierA, code }))
      .rejects.toMatchObject({ extensions: { code: 'PAIRING_CODE_INVALID' } });
  });
});

describe('revokeDevice and listDevices', () => {
  async function pairedCounter() {
    const { code } = await newCode();
    return deviceService.pairDevice({ user: cashierA, code });
  }

  test('revoked device fails immediately with DEVICE_REVOKED (TC-21)', async () => {
    const { device, deviceToken } = await pairedCounter();
    const revoked = await deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: device._id });
    expect(revoked).toMatchObject({ revoked: true, revokedBy: 'u-admin-a' });
    await expect(guards.requireDevice(ctx(deviceToken), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REVOKED' } });
  });

  test('revoking twice returns the device and writes one audit event', async () => {
    const { device } = await pairedCounter();
    await deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: device._id });
    await expect(deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: device._id }))
      .resolves.toMatchObject({ revoked: true });
    expect(AuditEvent.rows.filter((r) => r.action === 'device.revoke')).toHaveLength(1);
  });

  test('cross-store: admin of B cannot revoke a device of A', async () => {
    const { device, deviceToken } = await pairedCounter();
    await expect(deviceService.revokeDevice({ admin: { ...adminA, _id: 'u-admin-b', storeId: STORE_B }, storeId: STORE_B, deviceId: device._id }))
      .rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    await expect(guards.requireDevice(ctx(deviceToken), STORE_A)).resolves.toBeTruthy();
  });

  test('listDevices: own store only, no hashes', async () => {
    await pairedCounter();
    await newCode('Second');
    await deviceService.createPairingCode({ admin: { ...adminA, storeId: STORE_B }, storeId: STORE_B, name: 'B', platform: 'pwa_mobile' });
    const list = await deviceService.listDevices(STORE_A);
    expect(list.map((d) => d.seriesPrefix)).toEqual(['C1', 'C2']);
    expect(list.map((d) => d.paired)).toEqual([true, false]);
    list.forEach((d) => { expect(d.tokenHash).toBeUndefined(); expect(d.pairingCodeHash).toBeUndefined(); });
  });
});

test('audit: code, pair and revoke are chained events with no secrets in them', async () => {
  const { device, code } = await newCode();
  const { deviceToken } = await deviceService.pairDevice({ user: cashierA, code });
  await deviceService.revokeDevice({ admin: adminA, storeId: STORE_A, deviceId: device._id });
  expect(AuditEvent.rows.map((r) => [r.seq, r.action, r.actorRole])).toEqual([
    [1, 'device.pairing_code', 'admin'],
    [2, 'device.pair', 'cashier'],
    [3, 'device.revoke', 'admin'],
  ]);
  const dump = JSON.stringify(AuditEvent.rows);
  expect(dump).not.toContain(code);
  expect(dump).not.toContain(deviceToken);
  await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: true, count: 3 });
});
