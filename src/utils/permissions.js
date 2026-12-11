'use strict';

/**
 * POS permission keys and role defaults (11 §3, 02 §1.4).
 *
 * The keys are booleans on StaffPermission. A store admin always passes
 * requirePermission without a StaffPermission document; for everyone else the
 * document is the only source of truth. These defaults are written into that
 * document when the admin gives someone a POS role (posRoleService.setPosRole);
 * the admin can then change single keys per person.
 */

const { Roles } = require('../constants/roles');

/** Every POS permission key, in the order of 11 §3. */
const POS_PERMISSION_KEYS = Object.freeze([
  'canBill',
  'canVoid',
  'canReturn',
  'canReturnWithoutInvoice',
  'canPriceOverride',
  'canOpenDrawer',
  'canCloseShift',
  'canAdjustStock',
  'canPurchase',
  'canViewReports',
  'canExport',
  'canManageCustomers',
  'canGiveCredit',
]);

const NONE = Object.freeze(Object.fromEntries(POS_PERMISSION_KEYS.map((k) => [k, false])));

/**
 * 11 §3 table. Notes kept from the table:
 *   cashier canReturn   = within the return window/threshold; outside needs a grant.
 *   cashier canOpenDrawer = cash in/out below threshold; above needs a grant.
 *   cashier canViewReports = own shift only (enforced by the reports WP, 16).
 *   manager canVoid     = also the approver for others' voids.
 * Plain staff (scan-and-go exit desk) get no POS keys by default.
 */
const ROLE_DEFAULTS = Object.freeze({
  [Roles.CASHIER]: Object.freeze({
    ...NONE,
    canBill: true,
    canReturn: true,
    canOpenDrawer: true,
    canCloseShift: true,
    canViewReports: true,
    canManageCustomers: true,
  }),
  [Roles.STAFF]: NONE,
  [Roles.MANAGER]: Object.freeze({
    ...NONE,
    canBill: true,
    canVoid: true,
    canReturn: true,
    canReturnWithoutInvoice: true,
    canPriceOverride: true,
    canOpenDrawer: true,
    canCloseShift: true,
    canAdjustStock: true,
    canPurchase: true,
    canViewReports: true,
    canManageCustomers: true,
    canGiveCredit: true,
  }),
});

function isPosPermissionKey(key) {
  return POS_PERMISSION_KEYS.includes(key);
}

/**
 * Default POS keys for a role. Unknown roles (customer, admin, …) get none:
 * admins never need a StaffPermission document to pass.
 * @returns {Record<string, boolean>} a fresh, mutable copy
 */
function defaultsForRole(role) {
  return { ...(ROLE_DEFAULTS[role] || NONE) };
}

module.exports = {
  POS_PERMISSION_KEYS,
  ROLE_DEFAULTS,
  isPosPermissionKey,
  defaultsForRole,
};

// ── Guards (11 §2). Re-exported from utils/guards.js: import them from there. ─

const crypto = require('crypto');
const { GraphQLError } = require('graphql');
const { RoleGroups } = require('../constants/roles');
const { POS_ERROR, POS_SECURITY } = require('../constants/pos');
const guards = require('./guards');
const logger = require('./logger');

const DEVICE_HEADER = 'x-dq-device';
const MAX_DEVICE_TOKEN_LENGTH = 200;

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function forbidden(message, extra = {}) {
  return new GraphQLError(message, { extensions: { code: 'FORBIDDEN', ...extra } });
}

/**
 * A DQ platform admin reaching into a store that is not their own does NOT get
 * store operations by default (founder, be#9 review): POS actions create legal
 * and money records in the merchant's name. A caller opts in explicitly for
 * the few support operations that need it. A platform admin acting on their
 * OWN store is that store's admin and is unaffected.
 */
function denyPlatformReach(user, storeId, allowPlatformAdmin, message, extra = {}) {
  if (allowPlatformAdmin || !guards.isPlatformAdmin(user)) return;
  if (user.storeId && String(user.storeId) === String(storeId)) return;
  logger.warn(`POS platform-admin reach denied: user=${user._id} store=${storeId}`);
  throw forbidden(message, { hint: 'PLATFORM_ADMIN_NOT_STORE_OPERATOR', ...extra });
}

/**
 * Tenancy + "works at this store": the user belongs to storeId (or is a
 * platform admin) AND holds a store-operator role. Customers never pass, even
 * if a stale storeId were left on their account.
 */
function requireStoreMember(user, storeId, { allowPlatformAdmin = false } = {}) {
  guards.requireStoreOwnership(user, storeId);
  denyPlatformReach(user, storeId, allowPlatformAdmin, 'This operation is for store staff only');
  if (!guards.hasRole(user, ...RoleGroups.STORE_OPERATORS)) {
    throw forbidden('This operation is for store staff only');
  }
}

/**
 * POS permission check (11 POS-SEC-003). Call after requireTargetStore.
 *   - tenancy: same store, or platform admin (requireStoreOwnership);
 *   - platform admin on a store that is not theirs: DENIED unless the caller
 *     passes { allowPlatformAdmin: true };
 *   - admin of the store: passes every key;
 *   - everyone else: must hold STAFF (cashier/manager ride on it, so removing
 *     someone from the store ends POS access) and an ACTIVE StaffPermission
 *     for this store with the key exactly true.
 * Throws a plain Error for an unknown key: a typo must fail loudly in tests,
 * not quietly deny in production.
 */
async function requirePermission(user, storeId, key, { allowPlatformAdmin = false } = {}) {
  if (!isPosPermissionKey(key)) throw new Error(`requirePermission: unknown POS permission '${key}'`);
  guards.requireStoreOwnership(user, storeId);
  denyPlatformReach(user, storeId, allowPlatformAdmin, `Missing permission: ${key}`, { permission: key });
  if (guards.hasRole(user, Roles.ADMIN)) return;
  if (!guards.hasRole(user, Roles.STAFF)) {
    throw forbidden(`Missing permission: ${key}`, { permission: key });
  }
  const StaffPermission = require('../models/StaffPermission');
  const perm = await StaffPermission.findOne({ staffId: user._id, storeId, isActive: true }).lean();
  if (perm?.[key] !== true) {
    logger.warn(`POS permission denied: user=${user._id} store=${storeId} key=${key}`);
    throw forbidden(`Missing permission: ${key}`, { permission: key });
  }
}

/** Device token from the request: context.deviceToken (WP-08 context) or the raw header. */
function deviceTokenFrom(context) {
  let token = context?.deviceToken ?? context?.req?.headers?.[DEVICE_HEADER];
  if (Array.isArray(token)) [token] = token;
  if (typeof token !== 'string') return null;
  token = token.trim();
  if (!token || token.length > MAX_DEVICE_TOKEN_LENGTH) return null;
  return token;
}

/**
 * [device] guard (11 POS-SEC-008/009). The x-dq-device token must belong to an
 * unrevoked device of storeId. A token of another store answers
 * DEVICE_REQUIRED, exactly like an unknown token, so it reveals nothing.
 * Sets context.device and returns it. lastSeenAt is written at most once a
 * minute and never blocks or fails the request.
 */
async function requireDevice(context, storeId) {
  const token = deviceTokenFrom(context);
  if (!token) {
    throw new GraphQLError('This counter is not paired. Pair it from the admin app first.', {
      extensions: { code: POS_ERROR.DEVICE_REQUIRED },
    });
  }
  const Device = require('../models/Device');
  const device = await Device.findOne({ tokenHash: sha256(token), storeId }).lean();
  if (!device) {
    throw new GraphQLError('This counter is not paired with this store.', {
      extensions: { code: POS_ERROR.DEVICE_REQUIRED },
    });
  }
  if (device.revokedAt) {
    throw new GraphQLError('This counter was removed by the store admin. Pair it again.', {
      extensions: { code: POS_ERROR.DEVICE_REVOKED },
    });
  }
  const now = new Date();
  const staleBefore = new Date(now.getTime() - POS_SECURITY.DEVICE_SEEN_THROTTLE_MS);
  if (!device.lastSeenAt || new Date(device.lastSeenAt) < staleBefore) {
    Device.updateOne(
      { _id: device._id, $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: staleBefore } }] },
      { $set: { lastSeenAt: now } },
    ).catch((err) => logger.warn(`device lastSeenAt update failed: device=${device._id} ${err.message}`));
  }
  if (context) context.device = device;
  return device;
}

module.exports.requireStoreMember = requireStoreMember;
module.exports.requirePermission = requirePermission;
module.exports.requireDevice = requireDevice;
module.exports.deviceTokenFrom = deviceTokenFrom;
module.exports.hashToken = sha256;
module.exports.DEVICE_HEADER = DEVICE_HEADER;
