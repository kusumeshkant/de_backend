'use strict';

/**
 * be#9 review fix (1): removing someone from a store ends every POS right, and
 * nothing comes back on a re-invite, to the same store or another one.
 * Real inviteService / permissionService / guards / approvalService,
 * in-memory models.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('resend', () => ({ Resend: jest.fn() }));
jest.mock('../src/models/User', () => require('./helpers/memoryModel').createModel({ name: 'User' }));
jest.mock('../src/models/StaffPermission', () => require('./helpers/memoryModel').createModel({
  name: 'StaffPermission', unique: [(d) => `${d.staffId}|${d.storeId}`],
}));
jest.mock('../src/models/StaffInvite', () => require('./helpers/memoryModel').createModel({ name: 'StaffInvite' }));
jest.mock('../src/models/AuditEvent', () => require('./helpers/memoryModel').createModel({
  name: 'AuditEvent', unique: [(d) => `${d.storeId}|${d.seq}`],
}));
jest.mock('../src/models/ApprovalGrant', () => require('./helpers/memoryModel').createModel({ name: 'ApprovalGrant' }));
jest.mock('../src/models/PermissionRequest', () => ({ findById: jest.fn(), updateMany: jest.fn() }));

jest.setTimeout(20000);

const bcrypt = require('bcryptjs');
const User = require('../src/models/User');
const StaffPermission = require('../src/models/StaffPermission');
const StaffInvite = require('../src/models/StaffInvite');
const AuditEvent = require('../src/models/AuditEvent');
const PermissionRequest = require('../src/models/PermissionRequest');
const logger = require('../src/utils/logger');
const inviteService = require('../src/services/inviteService');
const permissionService = require('../src/services/permissionService');
const posRoleService = require('../src/services/posRoleService');
const approvalService = require('../src/services/approvalService');
const auditService = require('../src/services/auditService');
const guards = require('../src/utils/guards');
const { POS_PERMISSION_KEYS, defaultsForRole } = require('../src/utils/permissions');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const adminA = { _id: 'u-admin-a', roles: ['admin'], storeId: STORE_A };
const adminB = { _id: 'u-admin-b', roles: ['admin'], storeId: STORE_B };
const DEVICE_A = { _id: 'dev-a1', storeId: STORE_A };
const FUTURE = new Date(Date.now() + 86400000);

const row = (id) => User.rows.find((u) => u._id === id);
const perm = (id, store) => StaffPermission.rows.find((p) => p.staffId === id && p.storeId === store);

let managerHash;
beforeAll(async () => { managerHash = await bcrypt.hash('4826', 4); });

beforeEach(() => {
  User.reset([
    { _id: 'u-mgr', firebase_uid: 'fb-mgr', roles: ['customer', 'staff', 'manager'], storeId: STORE_A,
      managerPinHash: managerHash, pinFailedCount: 2, pinLockedUntil: null },
    { _id: 'u-cashier', firebase_uid: 'fb-cashier', roles: ['staff', 'cashier'], storeId: STORE_A },
    { ...adminA, firebase_uid: 'fb-admin-a' },
    { ...adminB, firebase_uid: 'fb-admin-b' },
  ]);
  StaffPermission.reset([
    { staffId: 'u-mgr', storeId: STORE_A, isActive: true, canDiscount: true, maxDiscountPercent: 20,
      canEditProductInfo: true, ...defaultsForRole('manager') },
    { staffId: 'u-cashier', storeId: STORE_A, isActive: true, ...defaultsForRole('cashier') },
  ]);
  StaffInvite.reset([
    { token: 'DQ-AAAA-AAAA', storeId: STORE_A, used: false, expiresAt: FUTURE },
    { token: 'DQ-BBBB-BBBB', storeId: STORE_B, used: false, expiresAt: FUTURE },
  ]);
  AuditEvent.reset();
  logger.error.mockClear();
});

describe('removeStaff', () => {
  test('strips staff + cashier/manager, the PIN and lockout state; keeps customer; clears the store', async () => {
    await expect(inviteService.removeStaff('u-mgr')).resolves.toBe(true);
    const u = row('u-mgr');
    expect(u.roles).toEqual(['customer']);
    expect(u.storeId).toBeNull();
    expect(u.managerPinHash).toBeUndefined();
    expect(u).toMatchObject({ pinFailedCount: 0, pinLockedUntil: null });
  });

  test('disables the StaffPermission and zeroes every grant (POS, discount, product)', async () => {
    await inviteService.removeStaff('u-mgr');
    const p = perm('u-mgr', STORE_A);
    expect(p.isActive).toBe(false);
    POS_PERMISSION_KEYS.forEach((k) => expect(p[k]).toBe(false));
    expect(p).toMatchObject({ canDiscount: false, maxDiscountPercent: 0, canEditProductInfo: false,
      canAddProduct: false, canDeleteProduct: false, canBulkUploadProducts: false });
    expect(perm('u-cashier', STORE_A).isActive).toBe(true);    // nobody else touched
  });

  test('permissions are revoked before the user document changes (safe order)', async () => {
    const order = [];
    StaffPermission.updateMany.mockImplementationOnce(async () => { order.push('permissions'); return {}; });
    User.findByIdAndUpdate.mockImplementationOnce(async () => { order.push('user'); return {}; });
    await inviteService.removeStaff('u-mgr');
    expect(order).toEqual(['permissions', 'user']);
  });

  test('audited on the old store, chain intact', async () => {
    await inviteService.removeStaff('u-mgr');
    expect(AuditEvent.rows).toEqual([expect.objectContaining({
      storeId: STORE_A, action: 'staff.removed', refId: 'u-mgr', data: { removedRoles: ['staff', 'manager'] },
    })]);
    await expect(auditService.verifyChain(STORE_A)).resolves.toMatchObject({ ok: true });
  });

  test('an audit failure is logged and does not undo or block the removal', async () => {
    AuditEvent.findOne.mockImplementationOnce(() => { throw new Error('db down'); });
    await expect(inviteService.removeStaff('u-mgr')).resolves.toBe(true);
    expect(row('u-mgr').roles).toEqual(['customer']);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('removeStaff audit failed'));
  });

  test('right after removal: no POS permission, cannot approve, cannot set a PIN', async () => {
    await inviteService.removeStaff('u-mgr');
    const u = row('u-mgr');
    await expect(guards.requirePermission(u, STORE_A, 'canBill')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(approvalService.requestApproval({
      user: { _id: 'u-cashier' }, storeId: STORE_A, device: DEVICE_A, action: 'PRICE_OVERRIDE', pin: '4826',
    })).rejects.toMatchObject({ extensions: { code: 'PIN_INVALID' } });
    await expect(approvalService.setManagerPin({ user: u, pin: '2580' })).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('a user without a store (already removed) is handled without an audit line', async () => {
    await inviteService.removeStaff('u-mgr');
    await inviteService.removeStaff('u-mgr');
    expect(AuditEvent.rows).toHaveLength(1);
  });
});

describe('re-invite after removal', () => {
  test('same store: back as plain staff with NO old rights until the admin grants them again', async () => {
    await inviteService.removeStaff('u-mgr');
    await inviteService.acceptInvite({ token: 'DQ-AAAA-AAAA', uid: 'fb-mgr' });
    const u = row('u-mgr');
    expect(u.roles).toEqual(['customer', 'staff']);
    expect(u.storeId).toBe(STORE_A);
    expect(u.managerPinHash).toBeUndefined();
    for (const key of POS_PERMISSION_KEYS) {
      await expect(guards.requirePermission(u, STORE_A, key)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
    expect(await permissionService.checkPermission('u-mgr', STORE_A, 'canDiscount')).toBe(false);
    expect(await permissionService.checkPermission('u-mgr', STORE_A, 'canEditProductInfo')).toBe(false);
  });

  test('same store: a later discount approval re-activates the document but revives NO old key', async () => {
    await inviteService.removeStaff('u-mgr');
    await inviteService.acceptInvite({ token: 'DQ-AAAA-AAAA', uid: 'fb-mgr' });
    PermissionRequest.findById.mockResolvedValueOnce({
      _id: 'req-1', staffId: 'u-mgr', storeId: STORE_A, requestType: 'discount', status: 'pending',
      requestedMaxDiscountPercent: 5, save: jest.fn(),
    });
    await permissionService.approveRequest('req-1', { adminId: 'u-admin-a' });
    const u = row('u-mgr');
    expect(perm('u-mgr', STORE_A)).toMatchObject({ isActive: true, canDiscount: true, maxDiscountPercent: 5, canEditProductInfo: false });
    for (const key of POS_PERMISSION_KEYS) {
      await expect(guards.requirePermission(u, STORE_A, key)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
  });

  test('same store: the admin grants a POS role again → exactly that role’s defaults', async () => {
    await inviteService.removeStaff('u-mgr');
    await inviteService.acceptInvite({ token: 'DQ-AAAA-AAAA', uid: 'fb-mgr' });
    await posRoleService.setPosRole({ admin: adminA, storeId: STORE_A, userId: 'u-mgr', role: 'cashier' });
    const u = row('u-mgr');
    await expect(guards.requirePermission(u, STORE_A, 'canBill')).resolves.toBeUndefined();
    await expect(guards.requirePermission(u, STORE_A, 'canVoid')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  test('other store: no rights at B, none left at A, old PIN gone', async () => {
    await inviteService.removeStaff('u-mgr');
    await inviteService.acceptInvite({ token: 'DQ-BBBB-BBBB', uid: 'fb-mgr' });
    const u = row('u-mgr');
    expect(u).toMatchObject({ roles: ['customer', 'staff'], storeId: STORE_B });
    await expect(guards.requirePermission(u, STORE_B, 'canBill')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(guards.requirePermission(u, STORE_A, 'canBill')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(perm('u-mgr', STORE_B)).toBeUndefined();
    // The old A document stays disabled even if the person is ever invited back to A by mistake.
    expect(perm('u-mgr', STORE_A).isActive).toBe(false);
    // Admin of B grants manager: B rights only, and they must set a NEW PIN to approve.
    await posRoleService.setPosRole({ admin: adminB, storeId: STORE_B, userId: 'u-mgr', role: 'manager' });
    await expect(guards.requirePermission(row('u-mgr'), STORE_B, 'canVoid')).resolves.toBeUndefined();
    expect(row('u-mgr').managerPinHash).toBeUndefined();
  });
});
