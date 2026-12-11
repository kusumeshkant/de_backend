'use strict';

/**
 * WP-07 guards: requirePermission (11 §2–3, checklist 1.26), requireStoreMember,
 * requireDevice (POS-SEC-008/009, TC-21). Real guards, in-memory models.
 *
 * The expected table below is typed out from 11 §3 on purpose (not derived
 * from utils/permissions.js), so a silent change to the defaults fails here.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/StaffPermission', () => require('./helpers/memoryModel').createModel({
  name: 'StaffPermission',
  unique: [(d) => `${d.staffId}|${d.storeId}`],
}));
jest.mock('../src/models/Device', () => require('./helpers/memoryModel').createModel({
  name: 'Device',
  unique: [(d) => `${d.storeId}|${d.seriesPrefix}`, (d) => d.tokenHash || null],
}));

const crypto = require('crypto');
const StaffPermission = require('../src/models/StaffPermission');
const Device = require('../src/models/Device');
const { tick } = require('./helpers/memoryModel');
const guards = require('../src/utils/guards');
const { POS_PERMISSION_KEYS, defaultsForRole } = require('../src/utils/permissions');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const ACTORS = {
  customer:      { _id: 'u-customer', roles: ['customer'], storeId: null },
  staff:         { _id: 'u-staff', roles: ['staff'], storeId: STORE_A },
  cashier:       { _id: 'u-cashier', roles: ['staff', 'cashier'], storeId: STORE_A },
  manager:       { _id: 'u-manager', roles: ['staff', 'manager'], storeId: STORE_A },
  admin:         { _id: 'u-admin', roles: ['admin'], storeId: STORE_A },
  otherAdmin:    { _id: 'u-admin-b', roles: ['admin'], storeId: STORE_B },
  platformAdmin: { _id: 'u-platform', roles: ['admin', 'platform_admin'], storeId: null },
};

const Y = true;
const N = false;
// 11 §3, columns: customer, staff, cashier, manager, admin (A), admin of B, platform admin.
// Platform admin (no store of their own) is DENIED by default (founder, be#9 review).
const EXPECTED = {
  canBill:                 [N, N, Y, Y, Y, N, N],
  canVoid:                 [N, N, N, Y, Y, N, N],
  canReturn:               [N, N, Y, Y, Y, N, N],
  canReturnWithoutInvoice: [N, N, N, Y, Y, N, N],
  canPriceOverride:        [N, N, N, Y, Y, N, N],
  canOpenDrawer:           [N, N, Y, Y, Y, N, N],
  canCloseShift:           [N, N, Y, Y, Y, N, N],
  canAdjustStock:          [N, N, N, Y, Y, N, N],
  canPurchase:             [N, N, N, Y, Y, N, N],
  canViewReports:          [N, N, Y, Y, Y, N, N],
  canExport:               [N, N, N, N, Y, N, N],
  canManageCustomers:      [N, N, Y, Y, Y, N, N],
  canGiveCredit:           [N, N, N, Y, Y, N, N],
};
const ACTOR_ORDER = ['customer', 'staff', 'cashier', 'manager', 'admin', 'otherAdmin', 'platformAdmin'];

function seedPermissions() {
  StaffPermission.reset([
    // Plain staff has a document from the discount flow, with no POS keys.
    { staffId: 'u-staff', storeId: STORE_A, isActive: true, canDiscount: true, ...defaultsForRole('staff') },
    { staffId: 'u-cashier', storeId: STORE_A, isActive: true, ...defaultsForRole('cashier') },
    { staffId: 'u-manager', storeId: STORE_A, isActive: true, ...defaultsForRole('manager') },
    // A customer with a stray all-true document must still fail (no store, no staff role).
    { staffId: 'u-customer', storeId: STORE_A, isActive: true, ...Object.fromEntries(POS_PERMISSION_KEYS.map((k) => [k, true])) },
  ]);
}

describe('requirePermission: authorisation matrix (11 §3 × 7 actors)', () => {
  beforeEach(seedPermissions);

  test('the table covers every POS key', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...POS_PERMISSION_KEYS].sort());
  });

  const cases = [];
  for (const key of POS_PERMISSION_KEYS) {
    ACTOR_ORDER.forEach((actor, i) => cases.push([key, actor, EXPECTED[key][i]]));
  }

  test.each(cases)('%s × %s → allowed=%s', async (key, actor, allowed) => {
    const run = guards.requirePermission(ACTORS[actor], STORE_A, key);
    if (allowed) {
      await expect(run).resolves.toBeUndefined();
    } else {
      await expect(run).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
  });
});

describe('requirePermission: edge cases', () => {
  beforeEach(seedPermissions);

  test('cross-store: a manager of A is refused on B before any permission lookup', async () => {
    StaffPermission.findOne.mockClear();
    await expect(guards.requirePermission(ACTORS.manager, STORE_B, 'canBill'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(StaffPermission.findOne).not.toHaveBeenCalled();
  });

  test('a deactivated StaffPermission grants nothing', async () => {
    StaffPermission.rows.find((r) => r.staffId === 'u-cashier').isActive = false;
    await expect(guards.requirePermission(ACTORS.cashier, STORE_A, 'canBill'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN', permission: 'canBill' } });
  });

  test('cashier role without staff (removed from staff) is refused even with a document', async () => {
    const removed = { ...ACTORS.cashier, roles: ['customer', 'cashier'] };
    await expect(guards.requirePermission(removed, STORE_A, 'canBill'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('a key set to anything but true (e.g. "true" string) denies', async () => {
    StaffPermission.rows.find((r) => r.staffId === 'u-cashier').canBill = 'true';
    await expect(guards.requirePermission(ACTORS.cashier, STORE_A, 'canBill')).rejects.toBeTruthy();
  });

  test('admin per-person change wins over role defaults', async () => {
    StaffPermission.rows.find((r) => r.staffId === 'u-cashier').canVoid = true;
    await expect(guards.requirePermission(ACTORS.cashier, STORE_A, 'canVoid')).resolves.toBeUndefined();
  });

  test('unknown key fails loudly (programming error), not as FORBIDDEN', async () => {
    await expect(guards.requirePermission(ACTORS.admin, STORE_A, 'canBil'))
      .rejects.toThrow("unknown POS permission 'canBil'");
  });

  test('platform admin on a store that is not theirs: refused, hint PLATFORM_ADMIN_NOT_STORE_OPERATOR, no lookup', async () => {
    StaffPermission.findOne.mockClear();
    await expect(guards.requirePermission(ACTORS.platformAdmin, STORE_A, 'canBill'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN', hint: 'PLATFORM_ADMIN_NOT_STORE_OPERATOR', permission: 'canBill' } });
    expect(StaffPermission.findOne).not.toHaveBeenCalled();
  });

  test('platform admin passes only with an explicit opt-in', async () => {
    await expect(guards.requirePermission(ACTORS.platformAdmin, STORE_A, 'canExport', { allowPlatformAdmin: true }))
      .resolves.toBeUndefined();
  });

  test('platform admin who is the admin of THIS store passes as its admin', async () => {
    const ownStore = { ...ACTORS.platformAdmin, storeId: STORE_A };
    await expect(guards.requirePermission(ownStore, STORE_A, 'canVoid')).resolves.toBeUndefined();
    await expect(guards.requirePermission(ownStore, STORE_B, 'canVoid')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('the opt-in does not widen anyone else', async () => {
    await expect(guards.requirePermission(ACTORS.otherAdmin, STORE_A, 'canBill', { allowPlatformAdmin: true }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(guards.requirePermission(ACTORS.staff, STORE_A, 'canBill', { allowPlatformAdmin: true }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('store-less non-platform user gets NO_STORE_LINKED', async () => {
    await expect(guards.requirePermission(ACTORS.customer, STORE_A, 'canBill'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN', hint: 'NO_STORE_LINKED' } });
  });
});

describe('requireStoreMember', () => {
  test.each([
    ['staff', STORE_A, true],
    ['cashier', STORE_A, true],
    ['manager', STORE_A, true],
    ['admin', STORE_A, true],
    ['platformAdmin', STORE_A, false],
    ['customer', STORE_A, false],
    ['otherAdmin', STORE_A, false],
    ['cashier', STORE_B, false],
  ])('%s on %s → allowed=%s', (actor, store, allowed) => {
    const run = () => guards.requireStoreMember(ACTORS[actor], store);
    if (allowed) expect(run).not.toThrow();
    else expect(run).toThrow(expect.objectContaining({ extensions: expect.objectContaining({ code: 'FORBIDDEN' }) }));
  });

  test('platform admin: own store or explicit opt-in only', () => {
    expect(() => guards.requireStoreMember({ ...ACTORS.platformAdmin, storeId: STORE_A }, STORE_A)).not.toThrow();
    expect(() => guards.requireStoreMember(ACTORS.platformAdmin, STORE_A, { allowPlatformAdmin: true })).not.toThrow();
  });

  test('a customer account that still carries a storeId is refused', () => {
    expect(() => guards.requireStoreMember({ _id: 'x', roles: ['customer'], storeId: STORE_A }, STORE_A))
      .toThrow('store staff only');
  });
});

describe('requireDevice (x-dq-device)', () => {
  const TOKEN_A = 'dqd_token-of-counter-1-store-a';
  const TOKEN_B = 'dqd_token-of-counter-1-store-b';
  const TOKEN_REVOKED = 'dqd_token-revoked';
  const ctx = (token, extra = {}) => ({ req: { headers: token == null ? {} : { 'x-dq-device': token } }, ...extra });

  beforeEach(() => {
    Device.reset([
      { storeId: STORE_A, seriesPrefix: 'C1', name: 'Counter 1', platform: 'pwa_desktop',
        tokenHash: sha256(TOKEN_A), revokedAt: null, lastSeenAt: null },
      { storeId: STORE_B, seriesPrefix: 'C1', name: 'Counter 1', platform: 'pwa_desktop',
        tokenHash: sha256(TOKEN_B), revokedAt: null, lastSeenAt: null },
      { storeId: STORE_A, seriesPrefix: 'C2', name: 'Old', platform: 'pwa_mobile',
        tokenHash: sha256(TOKEN_REVOKED), revokedAt: new Date('2026-12-01'), lastSeenAt: null },
    ]);
    Device.updateOne.mockClear();
  });

  test('no header → DEVICE_REQUIRED', async () => {
    await expect(guards.requireDevice(ctx(null), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REQUIRED' } });
  });

  test.each([[''], ['   '], ['x'.repeat(201)], [42]])('unusable header %p → DEVICE_REQUIRED', async (h) => {
    await expect(guards.requireDevice(ctx(h), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REQUIRED' } });
  });

  test('unknown token → DEVICE_REQUIRED', async () => {
    await expect(guards.requireDevice(ctx('dqd_nope'), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REQUIRED' } });
  });

  test('cross-store: a valid counter of B used on A → DEVICE_REQUIRED (reveals nothing)', async () => {
    await expect(guards.requireDevice(ctx(TOKEN_B), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REQUIRED' } });
  });

  test('TC-21 revoked device → DEVICE_REVOKED', async () => {
    await expect(guards.requireDevice(ctx(TOKEN_REVOKED), STORE_A)).rejects.toMatchObject({ extensions: { code: 'DEVICE_REVOKED' } });
  });

  test('valid device: returned, set on context, lastSeenAt written once', async () => {
    const context = ctx(TOKEN_A);
    const d = await guards.requireDevice(context, STORE_A);
    expect(d.seriesPrefix).toBe('C1');
    expect(context.device).toBe(d);
    await tick(); await tick();
    expect(Device.updateOne).toHaveBeenCalledTimes(1);
    expect(Device.rows[0].lastSeenAt).toBeInstanceOf(Date);

    Device.updateOne.mockClear();
    await guards.requireDevice(ctx(TOKEN_A), STORE_A);   // seen < 1 min ago
    expect(Device.updateOne).not.toHaveBeenCalled();
  });

  test('context.deviceToken (WP-08 context) is used before the header; array header takes the first', async () => {
    await expect(guards.requireDevice({ deviceToken: TOKEN_A, req: { headers: { 'x-dq-device': 'junk' } } }, STORE_A))
      .resolves.toMatchObject({ seriesPrefix: 'C1' });
    await expect(guards.requireDevice(ctx([TOKEN_A, 'junk']), STORE_A)).resolves.toMatchObject({ seriesPrefix: 'C1' });
  });

  test('a failing lastSeenAt write never fails the request', async () => {
    Device.updateOne.mockImplementationOnce(() => Promise.reject(new Error('db down')));
    await expect(guards.requireDevice(ctx(TOKEN_A), STORE_A)).resolves.toMatchObject({ seriesPrefix: 'C1' });
  });
});
