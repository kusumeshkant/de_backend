'use strict';

/**
 * approvalService — manager PIN and single-use approval grants (11 §4,
 * POS-SEC-004…006).
 *
 *   setManagerPin      manager/admin sets a 4–6 digit PIN (bcrypt, unique in the store)
 *   requestApproval    counter asks for approval of one action with a manager's PIN
 *                      → grant token (128-bit, 5 min) bound to action + store +
 *                        device + contextHash
 *   consumeGrant       the mutation that needs approval uses the grant once,
 *                      inside its own transaction
 *
 * The PIN identifies the approver (requestApproval carries no approver id, 03
 * §4.1), so PINs are unique among the store's managers and admins (setManagerPin
 * hides which refusal it was, throttles and audits, see there). Wrong PINs
 * count against the person ENTERING them (02 §1.3 puts pinFailedCount on User):
 * 5 wrong → PIN entry locked 15 min for that person. Every attempt is audited.
 *
 * contextHash = sha256(canonicalJSON(context)). The consuming mutation builds
 * the same context object from ITS OWN inputs (e.g. { amountPaise } of the cash
 * movement), so a grant for ₹500 cannot pay out ₹5,000. Each consuming WP
 * documents its context shape next to its APPROVAL_ACTION.
 *
 * Push approval (manager taps Approve in their app) is not built yet: it needs
 * a pending-request record and a manager-app screen. A request without a PIN
 * answers NOT_IMPLEMENTED until then.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { GraphQLError } = require('graphql');
const User = require('../models/User');
const ApprovalGrant = require('../models/ApprovalGrant');
const auditService = require('./auditService');
const { Roles } = require('../constants/roles');
const { POS_ERROR, POS_SECURITY, APPROVAL_ACTION, AUDIT_ACTION } = require('../constants/pos');
const { hashToken } = require('../utils/permissions');

const PIN_RE = /^\d+$/;

const gqlError = (message, code, extra = {}) => new GraphQLError(message, { extensions: { code, ...extra } });
const badInput = (message) => gqlError(message, 'BAD_USER_INPUT');

const hasRole = (u, r) => Array.isArray(u?.roles) && u.roles.includes(r);
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/** Admin of the store, or manager (who also holds STAFF) of the store. */
function canApprove(user, storeId) {
  if (!user || !sameId(user.storeId, storeId)) return false;
  return hasRole(user, Roles.ADMIN) || (hasRole(user, Roles.MANAGER) && hasRole(user, Roles.STAFF));
}

function isValidPinFormat(pin) {
  return typeof pin === 'string'
    && pin.length >= POS_SECURITY.PIN_MIN_LENGTH
    && pin.length <= POS_SECURITY.PIN_MAX_LENGTH
    && PIN_RE.test(pin);
}

/** 0000, 1111, 1234, 98765, …: guessed first, refused. */
function isTrivialPin(pin) {
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]);
  return steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1);
}

function contextHash(context) {
  return crypto.createHash('sha256').update(auditService.canonicalJSON(context ?? {}), 'utf8').digest('hex');
}

/** Managers/admins of the store who have a PIN, hash included. */
async function pinHolders(storeId) {
  const rows = await User.find({
    storeId,
    roles: { $in: [Roles.ADMIN, Roles.MANAGER] },
    managerPinHash: { $type: 'string' },
  }).select('+managerPinHash roles storeId').lean();
  return rows.filter((u) => canApprove(u, storeId));
}

/** One answer for every refusal of a well-formed PIN: never says WHY (taken vs. weak). */
const PIN_UNAVAILABLE = 'This PIN cannot be used. Choose a different one.';

/**
 * Counts one setManagerPin attempt in the person's hourly window.
 * @returns {Promise<{allowed: boolean, retryAfterS: number}>}
 */
async function takeSetPinAttempt(userId) {
  const now = Date.now();
  const windowStartedBefore = new Date(now - POS_SECURITY.PIN_SET_WINDOW_MS);
  // A new window when there is none or the old one has ended.
  await User.updateOne(
    { _id: userId, $or: [{ pinSetWindowStart: null }, { pinSetWindowStart: { $lt: windowStartedBefore } }] },
    { $set: { pinSetWindowStart: new Date(now), pinSetAttempts: 0 } },
  );
  const after = await User.findOneAndUpdate({ _id: userId }, { $inc: { pinSetAttempts: 1 } }, { new: true });
  const used = after?.pinSetAttempts ?? 1;
  const start = after?.pinSetWindowStart ? new Date(after.pinSetWindowStart).getTime() : now;
  return {
    allowed: used <= POS_SECURITY.PIN_SET_MAX_ATTEMPTS,
    retryAfterS: Math.max(1, Math.ceil((start + POS_SECURITY.PIN_SET_WINDOW_MS - now) / 1000)),
  };
}

/**
 * Manager/admin sets (or changes) their own PIN.
 *
 * PINs are unique among the store's approvers (the PIN names the approver), so
 * a refusal could hint that a colleague uses that PIN. Defences (founder, be#9
 * review): one generic message for "too easy" and "in use"; at most
 * PIN_SET_MAX_ATTEMPTS tries per hour per person (RATE_LIMITED after); every
 * attempt is audited (pin.set / pin.set_refused with the internal reason, never
 * the PIN); every holder's hash is compared, without stopping at a match, so
 * timing does not tell either.
 *
 * @returns {Promise<true>}
 */
async function setManagerPin({ user, pin }) {
  if (!user?.storeId || !canApprove(user, user.storeId)) {
    throw gqlError('Only a manager or admin of a store can set an approval PIN', 'FORBIDDEN');
  }
  const refused = async (reason, error) => {
    await auditService.record({ storeId: user.storeId, action: AUDIT_ACTION.PIN_SET_REFUSED, actor: user, data: { reason } });
    throw error;
  };

  const { allowed, retryAfterS } = await takeSetPinAttempt(user._id);
  if (!allowed) {
    await refused('throttled', gqlError('Too many PIN changes. Try again later.', POS_ERROR.RATE_LIMITED, { retryAfterS }));
  }
  if (!isValidPinFormat(pin)) {
    await refused('format', badInput(`PIN must be ${POS_SECURITY.PIN_MIN_LENGTH}–${POS_SECURITY.PIN_MAX_LENGTH} digits`));
  }

  const others = (await pinHolders(user.storeId)).filter((u) => !sameId(u._id, user._id));
  let taken = false;
  for (const other of others) {
    // eslint-disable-next-line no-await-in-loop -- deliberately all of them (timing)
    if (await bcrypt.compare(pin, other.managerPinHash)) taken = true;
  }
  if (taken) await refused('unavailable', badInput(PIN_UNAVAILABLE));
  if (isTrivialPin(pin)) await refused('weak', badInput(PIN_UNAVAILABLE));

  const managerPinHash = await bcrypt.hash(pin, POS_SECURITY.PIN_BCRYPT_COST);
  await User.updateOne({ _id: user._id }, { $set: { managerPinHash } });
  await auditService.record({ storeId: user.storeId, action: AUDIT_ACTION.PIN_SET, actor: user });
  return true;
}

/** Counts one wrong PIN for the requester; locks at the limit. Returns the lock time or null. */
async function countFailure(requesterId) {
  const after = await User.findOneAndUpdate(
    { _id: requesterId },
    { $inc: { pinFailedCount: 1 } },
    { new: true },
  );
  const count = after?.pinFailedCount ?? 1;
  if (count < POS_SECURITY.PIN_MAX_FAILURES) return { lockedUntil: null, count };
  const lockedUntil = new Date(Date.now() + POS_SECURITY.PIN_LOCK_MS);
  await User.updateOne({ _id: requesterId }, { $set: { pinLockedUntil: lockedUntil, pinFailedCount: 0 } });
  return { lockedUntil, count };
}

/**
 * Ask for approval of one action with a manager's PIN.
 *
 * @param {Object} p
 * @param {Object} p.user      requester (cashier at the counter), already guarded for the store
 * @param {string} p.storeId
 * @param {Object} p.device    from requireDevice: the grant is bound to this counter
 * @param {string} p.action    APPROVAL_ACTION value
 * @param {string} [p.pin]
 * @param {Object} [p.context] what is approved, e.g. { amountPaise: 50000 }
 * @returns {Promise<{grantToken: string, expiresAt: Date}>}
 */
async function requestApproval({ user, storeId, device, action, pin, context }) {
  if (!Object.values(APPROVAL_ACTION).includes(action)) throw badInput(`Unknown approval action '${action}'`);
  if (!device?._id || !sameId(device.storeId, storeId)) {
    throw gqlError('Approvals are bound to a paired counter', POS_ERROR.DEVICE_REQUIRED);
  }
  if (pin == null || pin === '') {
    throw gqlError('Approval by push to the manager app is not available yet; enter a manager PIN', 'NOT_IMPLEMENTED');
  }

  const requester = await User.findById(user._id).select('pinFailedCount pinLockedUntil').lean();
  const lockedUntil = requester?.pinLockedUntil ? new Date(requester.pinLockedUntil) : null;
  if (lockedUntil && lockedUntil > new Date()) {
    throw gqlError('Too many wrong PINs. Try again later.', POS_ERROR.PIN_LOCKED, { lockedUntil: lockedUntil.toISOString() });
  }

  let approver = null;
  if (isValidPinFormat(pin)) {
    for (const candidate of await pinHolders(storeId)) {
      if (await bcrypt.compare(pin, candidate.managerPinHash)) { approver = candidate; break; }
    }
  }

  const ctxHash = contextHash(context);
  if (!approver) {
    const { lockedUntil: nowLocked, count } = await countFailure(user._id);
    await auditService.record({
      storeId,
      action: AUDIT_ACTION.APPROVAL_DENIED,
      actor: user,
      deviceId: device._id,
      data: { action, reason: 'pin_invalid', attempt: count, locked: Boolean(nowLocked) },
    });
    if (nowLocked) {
      throw gqlError('Too many wrong PINs. Try again later.', POS_ERROR.PIN_LOCKED, { lockedUntil: nowLocked.toISOString() });
    }
    throw gqlError('Wrong PIN', POS_ERROR.PIN_INVALID, { attemptsLeft: POS_SECURITY.PIN_MAX_FAILURES - count });
  }

  if ((requester?.pinFailedCount ?? 0) > 0) {
    await User.updateOne({ _id: user._id }, { $set: { pinFailedCount: 0 } });
  }

  const grantToken = crypto.randomBytes(16).toString('base64url');
  const expiresAt = new Date(Date.now() + POS_SECURITY.APPROVAL_GRANT_TTL_MS);
  const grant = await ApprovalGrant.create({
    tokenHash: hashToken(grantToken),
    storeId,
    deviceId: device._id,
    action,
    contextHash: ctxHash,
    approverId: approver._id,
    requestedBy: user._id,
    method: 'pin',
    expiresAt,
  });
  await auditService.record({
    storeId,
    action: AUDIT_ACTION.APPROVAL_GRANTED,
    actor: user,
    deviceId: device._id,
    refType: 'ApprovalGrant',
    refId: grant._id,
    data: { action, approverId: String(approver._id), method: 'pin', contextHash: ctxHash },
  });
  return { grantToken, expiresAt };
}

/**
 * Use a grant once. Call inside the consuming mutation's transaction and pass
 * its session, so a failed bill does not burn the grant.
 *
 * @throws APPROVAL_REQUIRED (no token) · APPROVAL_INVALID (unknown, used,
 *         expired, other action/store/device, or different context)
 * @returns {Promise<Object>} the grant, with usedAt set
 */
async function consumeGrant({ token, storeId, deviceId, action, context, actor = null, session = null }) {
  if (!token) {
    throw gqlError('Manager approval is required', POS_ERROR.APPROVAL_REQUIRED, { actions: [action] });
  }
  if (typeof token !== 'string' || token.length > 100) {
    throw gqlError('Approval is not valid for this action', POS_ERROR.APPROVAL_INVALID);
  }
  const now = new Date();
  const grant = await ApprovalGrant.findOneAndUpdate(
    {
      tokenHash: hashToken(token),
      storeId,
      deviceId,
      action,
      contextHash: contextHash(context),
      usedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { usedAt: now } },
    { new: true, session },
  );
  if (!grant) throw gqlError('Approval is not valid for this action', POS_ERROR.APPROVAL_INVALID);
  await auditService.record({
    storeId,
    action: AUDIT_ACTION.APPROVAL_USED,
    actor,
    deviceId,
    refType: 'ApprovalGrant',
    refId: grant._id,
    data: { action, approverId: String(grant.approverId) },
  }, { session });
  return grant;
}

module.exports = {
  setManagerPin,
  requestApproval,
  consumeGrant,
  contextHash,
  // exported for tests
  isTrivialPin,
  isValidPinFormat,
  canApprove,
};
