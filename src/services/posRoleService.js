'use strict';

/**
 * posRoleService — the store admin gives staff a POS role and tunes their POS
 * permission keys (11 POS-SEC-001/002).
 *
 *   setPosRole        staff ⇄ cashier ⇄ manager. Adds the role NEXT TO staff
 *                     (constants/roles.js), and resets the person's POS keys to
 *                     that role's defaults (utils/permissions.js). Discount and
 *                     product keys on the same StaffPermission are untouched.
 *   setPosPermissions admin flips single keys for one person afterwards.
 *
 * Callers (WP-08 resolvers) check that the caller is the store's admin
 * (requireRole ADMIN + requireTargetStore). This service enforces that the
 * target works at that store and writes the audit events.
 */

const { GraphQLError } = require('graphql');
const User = require('../models/User');
const StaffPermission = require('../models/StaffPermission');
const auditService = require('./auditService');
const { Roles, RoleGroups } = require('../constants/roles');
const { AUDIT_ACTION } = require('../constants/pos');
const { defaultsForRole, isPosPermissionKey } = require('../utils/permissions');

const gqlError = (message, code) => new GraphQLError(message, { extensions: { code } });

async function loadStaffOfStore(userId, storeId) {
  const target = await User.findById(userId).lean();
  if (!target) throw gqlError('User not found', 'NOT_FOUND');
  if (String(target.storeId) !== String(storeId)) {
    throw gqlError('Access denied: user does not belong to this store', 'FORBIDDEN');
  }
  if (target.roles?.includes(Roles.ADMIN)) {
    throw gqlError('Store admins already have every POS permission', 'BAD_USER_INPUT');
  }
  if (!target.roles?.includes(Roles.STAFF)) {
    throw gqlError('Only staff of this store can get a POS role', 'BAD_USER_INPUT');
  }
  return target;
}

/**
 * @param {Object} p
 * @param {Object} p.admin   the store admin (caller)
 * @param {string} p.storeId
 * @param {string} p.userId
 * @param {'cashier'|'manager'|null} p.role  null = plain staff (no POS role)
 * @returns {Promise<{user: Object, permission: Object}>}
 */
async function setPosRole({ admin, storeId, userId, role }) {
  if (role != null && !RoleGroups.POS_ROLES.includes(role)) {
    throw gqlError(`role must be one of ${RoleGroups.POS_ROLES.join(', ')} or null`, 'BAD_USER_INPUT');
  }
  const target = await loadStaffOfStore(userId, storeId);
  const before = target.roles.find((r) => RoleGroups.POS_ROLES.includes(r)) ?? null;
  const roles = target.roles.filter((r) => !RoleGroups.POS_ROLES.includes(r));
  if (role) roles.push(role);

  const set = { roles };
  const unset = {};
  // A manager who stops being one can no longer approve: drop the PIN.
  if (before === Roles.MANAGER && role !== Roles.MANAGER) unset.managerPinHash = 1;
  const update = Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set };
  const user = await User.findOneAndUpdate({ _id: userId, storeId, roles: Roles.STAFF }, update, { new: true });
  if (!user) throw gqlError('User changed meanwhile; try again', 'CONFLICT');

  const permission = await StaffPermission.findOneAndUpdate(
    { staffId: userId, storeId },
    { $set: { ...defaultsForRole(role ?? Roles.STAFF), isActive: true, grantedBy: admin._id, grantedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  await auditService.record({
    storeId,
    action: AUDIT_ACTION.ROLE_CHANGE,
    actor: admin,
    refType: 'User',
    refId: userId,
    data: { from: before, to: role ?? null },
  });
  return { user, permission };
}

/**
 * @param {Object} p
 * @param {Object} p.admin
 * @param {string} p.storeId
 * @param {string} p.userId
 * @param {Record<string, boolean>} p.changes  POS keys only
 * @returns {Promise<Object>} the StaffPermission
 */
async function setPosPermissions({ admin, storeId, userId, changes }) {
  const entries = Object.entries(changes || {});
  if (entries.length === 0) throw gqlError('No permission changes given', 'BAD_USER_INPUT');
  for (const [k, v] of entries) {
    if (!isPosPermissionKey(k)) throw gqlError(`Unknown POS permission '${k}'`, 'BAD_USER_INPUT');
    if (typeof v !== 'boolean') throw gqlError(`Permission '${k}' must be true or false`, 'BAD_USER_INPUT');
  }
  await loadStaffOfStore(userId, storeId);
  const permission = await StaffPermission.findOneAndUpdate(
    { staffId: userId, storeId },
    { $set: { ...Object.fromEntries(entries), grantedBy: admin._id, grantedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  await auditService.record({
    storeId,
    action: AUDIT_ACTION.PERMISSION_CHANGE,
    actor: admin,
    refType: 'User',
    refId: userId,
    data: { changes: Object.fromEntries(entries) },
  });
  return permission;
}

module.exports = { setPosRole, setPosPermissions };
