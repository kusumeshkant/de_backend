'use strict';

/**
 * WP-07 roles (11 POS-SEC-001/002, 02 §4 M05): cashier/manager constants,
 * the legacy updateUserRole refusal, posRoleService, role defaults → guard,
 * migration 005.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/User', () => require('./helpers/memoryModel').createModel({ name: 'User' }));
jest.mock('../src/models/StaffPermission', () => require('./helpers/memoryModel').createModel({
  name: 'StaffPermission', unique: [(d) => `${d.staffId}|${d.storeId}`],
}));
jest.mock('../src/models/AuditEvent', () => require('./helpers/memoryModel').createModel({
  name: 'AuditEvent', unique: [(d) => `${d.storeId}|${d.seq}`],
}));

const User = require('../src/models/User');
const StaffPermission = require('../src/models/StaffPermission');
const AuditEvent = require('../src/models/AuditEvent');
const { Roles, RoleGroups } = require('../src/constants/roles');
const { FEATURE_KEYS } = require('../src/constants/feature_keys');
const posRoleService = require('../src/services/posRoleService');
const userService = require('../src/services/userService');
const guards = require('../src/utils/guards');
const { POS_PERMISSION_KEYS, ROLE_DEFAULTS, defaultsForRole } = require('../src/utils/permissions');
const m05 = require('../src/scripts/migrations/005_roles_pos');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const admin = { _id: 'u-admin', roles: ['admin'], storeId: STORE_A };

describe('constants', () => {
  test('cashier and manager exist, are store operators, and are refused by the legacy updateUserRole', () => {
    expect(Roles.CASHIER).toBe('cashier');
    expect(Roles.MANAGER).toBe('manager');
    expect(RoleGroups.STORE_OPERATORS).toEqual(expect.arrayContaining(['staff', 'admin', 'cashier', 'manager']));
    expect(RoleGroups.POS_ROLES).toEqual(['cashier', 'manager']);
    expect(RoleGroups.ALL).toEqual(expect.arrayContaining(['cashier', 'manager']));
    expect(RoleGroups.NON_SELF_ASSIGNABLE).toEqual(expect.arrayContaining(['platform_admin', 'cashier', 'manager']));
  });

  test.each([['cashier'], ['manager']])('userService.updateUserRole refuses %s (it would strip staff)', async (role) => {
    await expect(userService.updateUserRole('u-1', role, STORE_A)).rejects.toThrow('non-self-assignable');
  });

  test('posCounter feature key', () => {
    expect(FEATURE_KEYS.POS_COUNTER).toBe('posCounter');
  });

  test('User model: enum accepts the new roles; PIN hash is never selected by default', () => {
    const RealUser = jest.requireActual('../src/models/User');
    const u = new RealUser({ firebase_uid: 'x', roles: ['staff', 'cashier', 'manager'] });
    expect(u.validateSync()).toBeUndefined();
    expect(RealUser.schema.path('managerPinHash').options.select).toBe(false);
    expect(u.pinFailedCount).toBe(0);
    expect(u.pinLockedUntil).toBeNull();
    // Legacy `role` virtual is unchanged for old clients.
    expect(u.role).toBe('staff');
  });

  test('StaffPermission model: 13 POS keys, all default false', () => {
    const Real = jest.requireActual('../src/models/StaffPermission');
    const doc = new Real({ staffId: '0123456789abcdef01234567', storeId: '0123456789abcdef01234567' });
    POS_PERMISSION_KEYS.forEach((k) => expect(doc[k]).toBe(false));
  });

  test('role defaults: manager ⊇ cashier; nobody but admin gets canExport', () => {
    for (const k of POS_PERMISSION_KEYS) {
      if (ROLE_DEFAULTS.cashier[k]) expect(ROLE_DEFAULTS.manager[k]).toBe(true);
    }
    expect(ROLE_DEFAULTS.manager.canExport).toBe(false);
    expect(defaultsForRole('admin')).toEqual(Object.fromEntries(POS_PERMISSION_KEYS.map((k) => [k, false])));
    const copy = defaultsForRole('cashier');
    copy.canBill = false;
    expect(ROLE_DEFAULTS.cashier.canBill).toBe(true);   // copies, not the frozen table
  });
});

describe('posRoleService.setPosRole', () => {
  beforeEach(() => {
    User.reset([
      { _id: 'u-staff', roles: ['customer', 'staff'], storeId: STORE_A },
      { _id: 'u-mgr', roles: ['staff', 'manager'], storeId: STORE_A, managerPinHash: '$2a$10$x' },
      { _id: 'u-admin', roles: ['admin'], storeId: STORE_A },
      { _id: 'u-cust', roles: ['customer'], storeId: STORE_A },
      { _id: 'u-staff-b', roles: ['staff'], storeId: STORE_B },
    ]);
    StaffPermission.reset([
      { staffId: 'u-staff', storeId: STORE_A, isActive: true, canDiscount: true, maxDiscountPercent: 10 },
    ]);
    AuditEvent.reset();
  });
  const row = (id) => User.rows.find((u) => u._id === id);
  const perm = (id) => StaffPermission.rows.find((p) => p.staffId === id);

  test('staff → cashier: role added NEXT TO staff, cashier defaults written, discount keys kept, audited', async () => {
    await posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-staff', role: 'cashier' });
    expect(row('u-staff').roles).toEqual(['customer', 'staff', 'cashier']);
    expect(perm('u-staff')).toMatchObject({ ...defaultsForRole('cashier'), canDiscount: true, maxDiscountPercent: 10, isActive: true, grantedBy: 'u-admin' });
    expect(AuditEvent.rows[0]).toMatchObject({ action: 'role.change', refId: 'u-staff', data: { from: null, to: 'cashier' } });
  });

  test('then the guard follows the defaults: canBill yes, canVoid no', async () => {
    await posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-staff', role: 'cashier' });
    const user = row('u-staff');
    await expect(guards.requirePermission(user, STORE_A, 'canBill')).resolves.toBeUndefined();
    await expect(guards.requirePermission(user, STORE_A, 'canVoid')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('manager → cashier swaps the role, resets keys to cashier and drops the approval PIN', async () => {
    StaffPermission.reset([{ staffId: 'u-mgr', storeId: STORE_A, isActive: true, ...defaultsForRole('manager') }]);
    await posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-mgr', role: 'cashier' });
    expect(row('u-mgr').roles).toEqual(['staff', 'cashier']);
    expect(row('u-mgr').managerPinHash).toBeUndefined();
    expect(perm('u-mgr')).toMatchObject(defaultsForRole('cashier'));
  });

  test('null → back to plain staff, every POS key false', async () => {
    await posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-mgr', role: null });
    expect(row('u-mgr').roles).toEqual(['staff']);
    POS_PERMISSION_KEYS.forEach((k) => expect(perm('u-mgr')[k]).toBe(false));
  });

  test('a manager staying manager keeps the PIN', async () => {
    await posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-mgr', role: 'manager' });
    expect(row('u-mgr').managerPinHash).toBe('$2a$10$x');
  });

  test.each([
    ['another store’s staff', 'u-staff-b', 'cashier', 'FORBIDDEN'],
    ['an admin', 'u-admin', 'cashier', 'BAD_USER_INPUT'],
    ['a customer', 'u-cust', 'cashier', 'BAD_USER_INPUT'],
    ['nobody', 'u-nope', 'cashier', 'NOT_FOUND'],
    ['an unknown role', 'u-staff', 'platform_admin', 'BAD_USER_INPUT'],
  ])('refused for %s', async (_, userId, role, code) => {
    await expect(posRoleService.setPosRole({ admin, storeId: STORE_A, userId, role }))
      .rejects.toMatchObject({ extensions: { code } });
    expect(AuditEvent.rows).toHaveLength(0);
  });

  test('if staff was removed meanwhile, the role is not written (CONFLICT)', async () => {
    User.findOneAndUpdate.mockImplementationOnce(async () => null);
    await expect(posRoleService.setPosRole({ admin, storeId: STORE_A, userId: 'u-staff', role: 'cashier' }))
      .rejects.toMatchObject({ extensions: { code: 'CONFLICT' } });
  });
});

describe('posRoleService.setPosPermissions', () => {
  beforeEach(() => {
    User.reset([{ _id: 'u-cashier', roles: ['staff', 'cashier'], storeId: STORE_A }]);
    StaffPermission.reset([{ staffId: 'u-cashier', storeId: STORE_A, isActive: true, ...defaultsForRole('cashier') }]);
    AuditEvent.reset();
  });

  test('flips single keys and audits exactly the change', async () => {
    const p = await posRoleService.setPosPermissions({ admin, storeId: STORE_A, userId: 'u-cashier', changes: { canVoid: true, canBill: false } });
    expect(p).toMatchObject({ canVoid: true, canBill: false, canReturn: true });
    expect(AuditEvent.rows[0]).toMatchObject({ action: 'permission.change', data: { changes: { canVoid: true, canBill: false } } });
  });

  test.each([
    [{}],
    [{ canFly: true }],
    [{ canBill: 'yes' }],
    [{ canDiscount: true }],          // not a POS key: the discount flow owns it
  ])('refuses %p', async (changes) => {
    await expect(posRoleService.setPosPermissions({ admin, storeId: STORE_A, userId: 'u-cashier', changes }))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  test('cross-store target refused', async () => {
    await expect(posRoleService.setPosPermissions({ admin: { ...admin, storeId: STORE_B }, storeId: STORE_B, userId: 'u-cashier', changes: { canBill: true } }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('migration 005_roles_pos', () => {
  beforeEach(() => {
    User.reset([
      { _id: 'u1', roles: ['staff'] },
      { _id: 'u2', roles: ['staff', 'cashier'] },
      { _id: 'u3', roles: ['customer', 'manager'] },     // broken: manager without staff
    ]);
    StaffPermission.reset([
      { staffId: 'u1', storeId: STORE_A, canDiscount: true },
      { staffId: 'u2', storeId: STORE_A, ...defaultsForRole('cashier') },
    ]);
  });

  test('dry run (default) reports and writes nothing', async () => {
    const log = jest.fn();
    const res = await m05.run({ apply: false, User, StaffPermission, log });
    expect(res).toEqual({ posRoleUsers: 2, posRoleWithoutStaff: ['u3'], permissionsMissingKeys: 1, modified: 0 });
    expect(StaffPermission.rows[0].canBill).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('DRY RUN'));
  });

  test('apply writes every missing key as false, never true, and is idempotent', async () => {
    const res = await m05.run({ apply: true, User, StaffPermission, log: () => {} });
    expect(res.modified).toBe(13);
    POS_PERMISSION_KEYS.forEach((k) => expect(StaffPermission.rows[0][k]).toBe(false));
    expect(StaffPermission.rows[1]).toMatchObject(defaultsForRole('cashier'));
    expect(User.rows.find((u) => u._id === 'u3').roles).toEqual(['customer', 'manager']);   // reported, not changed
    const again = await m05.run({ apply: true, User, StaffPermission, log: () => {} });
    expect(again).toMatchObject({ permissionsMissingKeys: 0, modified: 0 });
  });
});
