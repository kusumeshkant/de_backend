'use strict';

/**
 * WP-07 approvals (11 §4, POS-SEC-004…006, TC-20): manager PIN, lockout,
 * single-use grants bound to action + store + device + context.
 * Real bcrypt (cost 10), in-memory models.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/User', () => require('./helpers/memoryModel').createModel({ name: 'User' }));
jest.mock('../src/models/ApprovalGrant', () => require('./helpers/memoryModel').createModel({
  name: 'ApprovalGrant', unique: [(d) => d.tokenHash],
}));
jest.mock('../src/models/AuditEvent', () => require('./helpers/memoryModel').createModel({
  name: 'AuditEvent', unique: [(d) => `${d.storeId}|${d.seq}`],
}));

jest.setTimeout(20000);

const bcrypt = require('bcryptjs');
const User = require('../src/models/User');
const ApprovalGrant = require('../src/models/ApprovalGrant');
const AuditEvent = require('../src/models/AuditEvent');
const approvalService = require('../src/services/approvalService');
const auditService = require('../src/services/auditService');
const { POS_SECURITY } = require('../src/constants/pos');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const DEVICE_A1 = { _id: 'dev-a1', storeId: STORE_A, seriesPrefix: 'C1' };
const DEVICE_A2 = { _id: 'dev-a2', storeId: STORE_A, seriesPrefix: 'C2' };
const DEVICE_B1 = { _id: 'dev-b1', storeId: STORE_B, seriesPrefix: 'C1' };

const users = {
  cashier:    { _id: 'u-cashier', roles: ['staff', 'cashier'], storeId: STORE_A },
  manager:    { _id: 'u-manager', roles: ['staff', 'manager'], storeId: STORE_A },
  manager2:   { _id: 'u-manager2', roles: ['staff', 'manager'], storeId: STORE_A },
  admin:      { _id: 'u-admin', roles: ['admin'], storeId: STORE_A },
  managerB:   { _id: 'u-manager-b', roles: ['staff', 'manager'], storeId: STORE_B },
  exManager:  { _id: 'u-ex', roles: ['customer', 'manager'], storeId: STORE_A },   // removed from staff
  staff:      { _id: 'u-staff', roles: ['staff'], storeId: STORE_A },
};

let hashes;
beforeAll(async () => {
  hashes = {
    manager: await bcrypt.hash('4826', 4),
    managerB: await bcrypt.hash('7391', 4),
    exManager: await bcrypt.hash('5550', 4),
  };
});

beforeEach(() => {
  User.reset([
    { ...users.cashier, pinFailedCount: 0, pinLockedUntil: null },
    { ...users.manager, managerPinHash: hashes.manager },
    { ...users.manager2 },
    { ...users.admin },
    { ...users.managerB, managerPinHash: hashes.managerB },
    { ...users.exManager, managerPinHash: hashes.exManager },
    { ...users.staff },
  ]);
  ApprovalGrant.reset();
  AuditEvent.reset();
});

const ask = (over = {}) => approvalService.requestApproval({
  user: users.cashier, storeId: STORE_A, device: DEVICE_A1,
  action: 'CASH_OUT_OVER_LIMIT', pin: '4826', context: { amountPaise: 50000 }, ...over,
});
const cashierRow = () => User.rows.find((u) => u._id === 'u-cashier');

describe('setManagerPin', () => {
  test('manager sets a PIN: stored as a bcrypt hash, audited', async () => {
    await expect(approvalService.setManagerPin({ user: users.manager2, pin: '2580' })).resolves.toBe(true);
    const row = User.rows.find((u) => u._id === 'u-manager2');
    expect(row.managerPinHash).toMatch(/^\$2[aby]\$10\$/);
    expect(await bcrypt.compare('2580', row.managerPinHash)).toBe(true);
    expect(AuditEvent.rows.map((r) => r.action)).toEqual(['pin.set']);
    expect(JSON.stringify(AuditEvent.rows)).not.toContain('2580');
  });

  test('admin may set one too', async () => {
    await expect(approvalService.setManagerPin({ user: users.admin, pin: '9157' })).resolves.toBe(true);
  });

  test.each([['cashier'], ['staff'], ['exManager'], ['managerB-on-no-store']])('%s cannot set a PIN', async (who) => {
    const user = who === 'managerB-on-no-store' ? { ...users.managerB, storeId: null } : users[who];
    await expect(approvalService.setManagerPin({ user, pin: '2580' })).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test.each([['123'], ['1234567'], ['12a4'], [''], [null], [2580]])('format %p refused', async (pin) => {
    await expect(approvalService.setManagerPin({ user: users.manager2, pin })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  test.each([['0000'], ['1234'], ['98765'], ['111111']])('trivial PIN %s refused with the generic message', async (pin) => {
    await expect(approvalService.setManagerPin({ user: users.manager2, pin }))
      .rejects.toMatchObject({ message: 'This PIN cannot be used. Choose a different one.', extensions: { code: 'BAD_USER_INPUT' } });
  });

  test('a PIN used by a colleague gets EXACTLY the same answer as a weak PIN (no hint whose it is)', async () => {
    const taken = await approvalService.setManagerPin({ user: users.manager2, pin: '4826' }).catch((e) => e);
    const weak = await approvalService.setManagerPin({ user: users.manager2, pin: '1234' }).catch((e) => e);
    expect(taken.message).toBe(weak.message);
    expect(taken.extensions).toEqual(weak.extensions);
    expect(User.rows.find((u) => u._id === 'u-manager2').managerPinHash).toBeUndefined();
  });

  test('every holder is compared even after a match (no timing hint)', async () => {
    User.rows.find((u) => u._id === 'u-admin').managerPinHash = await bcrypt.hash('9157', 4);
    const spy = jest.spyOn(bcrypt, 'compare');
    await approvalService.setManagerPin({ user: users.manager2, pin: '4826' }).catch(() => {});
    expect(spy).toHaveBeenCalledTimes(2);       // manager + admin of A, not stopping at the first
    spy.mockRestore();
  });

  test('every attempt is audited, with the internal reason and never the PIN', async () => {
    await approvalService.setManagerPin({ user: users.manager2, pin: '4826' }).catch(() => {});
    await approvalService.setManagerPin({ user: users.manager2, pin: '1234' }).catch(() => {});
    await approvalService.setManagerPin({ user: users.manager2, pin: '12a' }).catch(() => {});
    await approvalService.setManagerPin({ user: users.manager2, pin: '2580' });
    expect(AuditEvent.rows.map((r) => [r.action, r.data?.reason ?? null, r.actorId])).toEqual([
      ['pin.set_refused', 'unavailable', 'u-manager2'],
      ['pin.set_refused', 'weak', 'u-manager2'],
      ['pin.set_refused', 'format', 'u-manager2'],
      ['pin.set', null, 'u-manager2'],
    ]);
    const dump = JSON.stringify(AuditEvent.rows);
    ['4826', '1234', '12a', '2580'].forEach((pin) => expect(dump).not.toContain(`"${pin}"`));
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: true, count: 4 });
  });

  test('throttle: 5 attempts per hour per person (successes count too), then RATE_LIMITED, audited', async () => {
    for (const pin of ['4826', '1111', '12a', '2580', '3691']) {
      await approvalService.setManagerPin({ user: users.manager2, pin }).catch(() => {});
    }
    const sixth = await approvalService.setManagerPin({ user: users.manager2, pin: '7408' }).catch((e) => e);
    expect(sixth.extensions).toMatchObject({ code: 'RATE_LIMITED' });
    expect(sixth.extensions.retryAfterS).toBeGreaterThan(3500);
    expect(sixth.extensions.retryAfterS).toBeLessThanOrEqual(3600);
    expect(AuditEvent.rows.at(-1)).toMatchObject({ action: 'pin.set_refused', data: { reason: 'throttled' } });
    // a throttled attempt does not even look at the PIN: a colleague's PIN gets the same RATE_LIMITED
    await expect(approvalService.setManagerPin({ user: users.manager2, pin: '4826' }))
      .rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  });

  test('throttle is per person: another manager is unaffected', async () => {
    for (let i = 0; i < 6; i += 1) await approvalService.setManagerPin({ user: users.manager2, pin: '12a' }).catch(() => {});
    await expect(approvalService.setManagerPin({ user: users.manager, pin: '3691' })).resolves.toBe(true);
  });

  test('throttle window ends after an hour', async () => {
    for (let i = 0; i < 6; i += 1) await approvalService.setManagerPin({ user: users.manager2, pin: '12a' }).catch(() => {});
    User.rows.find((u) => u._id === 'u-manager2').pinSetWindowStart = new Date(Date.now() - POS_SECURITY.PIN_SET_WINDOW_MS - 1000);
    await expect(approvalService.setManagerPin({ user: users.manager2, pin: '2580' })).resolves.toBe(true);
    expect(User.rows.find((u) => u._id === 'u-manager2').pinSetAttempts).toBe(1);
  });

  test('the same PIN in another store is fine; re-setting your own PIN is fine', async () => {
    await expect(approvalService.setManagerPin({ user: users.manager2, pin: '7391' })).resolves.toBe(true);
    await expect(approvalService.setManagerPin({ user: users.manager, pin: '4826' })).resolves.toBe(true);
  });
});

describe('requestApproval with a PIN', () => {
  test('right PIN → grant token once, stored hashed, bound to action/store/device/context; audited', async () => {
    const { grantToken, expiresAt } = await ask();
    expect(grantToken).toMatch(/^[A-Za-z0-9_-]{22}$/);                      // 128 bits
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(POS_SECURITY.APPROVAL_GRANT_TTL_MS);
    expect(ApprovalGrant.rows).toHaveLength(1);
    const g = ApprovalGrant.rows[0];
    expect(g).toMatchObject({
      storeId: STORE_A, deviceId: 'dev-a1', action: 'CASH_OUT_OVER_LIMIT', approverId: 'u-manager',
      requestedBy: 'u-cashier', method: 'pin', contextHash: approvalService.contextHash({ amountPaise: 50000 }),
    });
    expect(JSON.stringify(g)).not.toContain(grantToken);
    expect(AuditEvent.rows.map((r) => [r.action, r.data.approverId])).toEqual([['approval.granted', 'u-manager']]);
  });

  test('admin PIN works too', async () => {
    User.rows.find((u) => u._id === 'u-admin').managerPinHash = await bcrypt.hash('3141', 4);
    await expect(ask({ pin: '3141' })).resolves.toHaveProperty('grantToken');
    expect(ApprovalGrant.rows[0].approverId).toBe('u-admin');
  });

  test('cross-store: a manager of B cannot approve on A', async () => {
    await expect(ask({ pin: '7391' })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID' } });
  });

  test('a manager removed from staff can no longer approve', async () => {
    await expect(ask({ pin: '5550' })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID' } });
  });

  test('wrong PIN → PIN_INVALID with attemptsLeft, counted on the requester, audited', async () => {
    await expect(ask({ pin: '0001' })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID', attemptsLeft: 4 } });
    expect(cashierRow().pinFailedCount).toBe(1);
    expect(AuditEvent.rows[0]).toMatchObject({ action: 'approval.denied', data: { reason: 'pin_invalid', attempt: 1 } });
  });

  test('5 wrong PINs lock PIN entry for 15 min; even the right PIN is refused while locked', async () => {
    for (let i = 1; i <= 4; i += 1) {
      await expect(ask({ pin: '0001' })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID' } });
    }
    const fifth = await ask({ pin: '0001' }).catch((e) => e);
    expect(fifth.extensions).toMatchObject({ code: 'PIN_LOCKED' });
    const lockedUntil = new Date(fifth.extensions.lockedUntil);
    expect(lockedUntil.getTime() - Date.now()).toBeGreaterThan(POS_SECURITY.PIN_LOCK_MS - 5000);
    await expect(ask()).rejects.toMatchObject({ extensions: { code: 'PIN_LOCKED' } });
    expect(ApprovalGrant.rows).toHaveLength(0);
    expect(AuditEvent.rows.filter((r) => r.action === 'approval.denied')).toHaveLength(5);
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: true, count: 5 });
  });

  test('after the lock ends the right PIN works and the counter restarts', async () => {
    Object.assign(cashierRow(), { pinFailedCount: 0, pinLockedUntil: new Date(Date.now() - 1000) });
    await expect(ask()).resolves.toHaveProperty('grantToken');
  });

  test('a success resets earlier failures', async () => {
    await ask({ pin: '0001' }).catch(() => {});
    await ask({ pin: '0001' }).catch(() => {});
    expect(cashierRow().pinFailedCount).toBe(2);
    await ask();
    expect(cashierRow().pinFailedCount).toBe(0);
  });

  test('a malformed PIN counts as a wrong attempt', async () => {
    await expect(ask({ pin: 'abcd' })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID' } });
    expect(cashierRow().pinFailedCount).toBe(1);
  });

  test('unknown action → BAD_USER_INPUT, nothing counted', async () => {
    await expect(ask({ action: 'FREE_STUFF' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(cashierRow().pinFailedCount).toBe(0);
  });

  test.each([[null], [DEVICE_B1]])('device %p (missing / other store) → DEVICE_REQUIRED', async (device) => {
    await expect(ask({ device })).rejects.toMatchObject({ extensions: { code: 'DEVICE_REQUIRED' } });
  });

  test('no PIN → NOT_IMPLEMENTED (push approval comes later)', async () => {
    await expect(ask({ pin: undefined })).rejects.toMatchObject({ extensions: { code: 'NOT_IMPLEMENTED' } });
  });
});

describe('consumeGrant (TC-20)', () => {
  const use = (grantToken, over = {}) => approvalService.consumeGrant({
    token: grantToken, storeId: STORE_A, deviceId: 'dev-a1', action: 'CASH_OUT_OVER_LIMIT',
    context: { amountPaise: 50000 }, actor: users.cashier, ...over,
  });

  test('used once; replay → APPROVAL_INVALID', async () => {
    const { grantToken } = await ask();
    await expect(use(grantToken)).resolves.toMatchObject({ usedAt: expect.any(Date), approverId: 'u-manager' });
    await expect(use(grantToken)).rejects.toMatchObject({ extensions: { code: 'APPROVAL_INVALID' } });
    expect(AuditEvent.rows.map((r) => r.action)).toEqual(['approval.granted', 'approval.used']);
  });

  test('₹500 grant used for ₹5,000 → APPROVAL_INVALID (11 §5)', async () => {
    const { grantToken } = await ask();
    await expect(use(grantToken, { context: { amountPaise: 500000 } })).rejects.toMatchObject({ extensions: { code: 'APPROVAL_INVALID' } });
    await expect(use(grantToken)).resolves.toBeTruthy();   // the failed try did not burn it
  });

  test.each([
    ['another action', { action: 'PRICE_OVERRIDE' }],
    ['another counter of the same store', { deviceId: DEVICE_A2._id }],
    ['another store', { storeId: STORE_B }],
    ['a made-up token', { token: 'x'.repeat(22) }],
    ['an absurdly long token', { token: 'x'.repeat(500) }],
  ])('grant for %s → APPROVAL_INVALID', async (_, over) => {
    const { grantToken } = await ask();
    await expect(use(grantToken, over)).rejects.toMatchObject({ extensions: { code: 'APPROVAL_INVALID' } });
  });

  test('expired grant → APPROVAL_INVALID', async () => {
    const { grantToken } = await ask();
    ApprovalGrant.rows[0].expiresAt = new Date(Date.now() - 1);
    await expect(use(grantToken)).rejects.toMatchObject({ extensions: { code: 'APPROVAL_INVALID' } });
  });

  test('no token → APPROVAL_REQUIRED listing the action', async () => {
    await expect(use(undefined)).rejects.toMatchObject({ extensions: { code: 'APPROVAL_REQUIRED', actions: ['CASH_OUT_OVER_LIMIT'] } });
  });

  test('context key order does not matter', async () => {
    const { grantToken } = await ask({ context: { amountPaise: 50000, reason: 'bank' } });
    await expect(use(grantToken, { context: { reason: 'bank', amountPaise: 50000 } })).resolves.toBeTruthy();
  });

  test('two mutations racing on one grant: exactly one wins', async () => {
    const { grantToken } = await ask();
    const r = await Promise.allSettled([use(grantToken), use(grantToken)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });

  test('the session of the caller is passed to the grant update', async () => {
    const { grantToken } = await ask();
    const session = { id: 'tx' };
    await use(grantToken, { session });
    expect(ApprovalGrant.findOneAndUpdate).toHaveBeenLastCalledWith(expect.any(Object), expect.any(Object), expect.objectContaining({ session }));
  });
});

test('helpers', () => {
  expect(approvalService.isTrivialPin('2580')).toBe(false);
  expect(approvalService.isTrivialPin('4321')).toBe(true);
  expect(approvalService.isValidPinFormat('123456')).toBe(true);
  expect(approvalService.canApprove(users.manager, STORE_B)).toBe(false);
  expect(approvalService.contextHash(undefined)).toBe(approvalService.contextHash({}));
});
