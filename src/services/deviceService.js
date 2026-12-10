'use strict';

/**
 * deviceService — pairing, listing and revoking POS counters (11 POS-SEC-007…009).
 *
 * Flow: the store admin calls createPairingCode → an 8-character code valid for
 * 10 minutes and a pending Device with the next free prefix (C1, C2, …). On the
 * counter, a signed-in member of that store calls pairDevice(code) → a device
 * token, returned exactly once; only its sha256 is stored. Every [device]
 * mutation sends it in the x-dq-device header (utils/guards requireDevice).
 *
 * Callers (WP-08 resolvers) do authentication and the admin check; this
 * service validates input, enforces the store binding, and writes the audit
 * events.
 */

const crypto = require('crypto');
const { GraphQLError } = require('graphql');
const Device = require('../models/Device');
const auditService = require('./auditService');
const { requireStoreMember, hashToken } = require('../utils/permissions');
const { POS_ERROR, POS_SECURITY, DEVICE_PLATFORM, AUDIT_ACTION } = require('../constants/pos');

const MAX_ATTEMPTS = 5;
const TOKEN_PREFIX = 'dqd_';
/** Fields never sent out of this service. */
const SECRET_FIELDS = ['tokenHash', 'pairingCodeHash'];

const badInput = (message) => new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

function publicDevice(d) {
  if (!d) return d;
  const out = { ...d };
  SECRET_FIELDS.forEach((k) => delete out[k]);
  out.revoked = Boolean(d.revokedAt);
  out.paired = Boolean(d.tokenHash);
  return out;
}

function newPairingCode() {
  const { PAIRING_CODE_ALPHABET: abc, PAIRING_CODE_LENGTH: n } = POS_SECURITY;
  let code = '';
  for (let i = 0; i < n; i += 1) code += abc[crypto.randomInt(abc.length)];
  return code;
}

/** Upper-cases and drops spaces/dashes; null if it cannot be a code. */
function normaliseCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, '');
  const { PAIRING_CODE_ALPHABET: abc, PAIRING_CODE_LENGTH: n } = POS_SECURITY;
  if (code.length !== n || [...code].some((c) => !abc.includes(c))) return null;
  return code;
}

function newDeviceToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

/** Lowest C<n> not used by any device of the store, or null when C1…C99 are all taken. */
function nextFreePrefix(usedPrefixes) {
  const used = new Set(usedPrefixes);
  for (let n = 1; n <= POS_SECURITY.DEVICE_PREFIX_MAX; n += 1) {
    const p = `${POS_SECURITY.DEVICE_PREFIX_LETTER}${n}`;
    if (!used.has(p)) return p;
  }
  return null;
}

function validateName(name) {
  const v = typeof name === 'string' ? name.trim() : '';
  if (!v || v.length > 40) throw badInput('Counter name must be 1–40 characters');
  return v;
}

function validatePlatform(platform) {
  if (!Object.values(DEVICE_PLATFORM).includes(platform)) {
    throw badInput(`platform must be one of ${Object.values(DEVICE_PLATFORM).join(', ')}`);
  }
  return platform;
}

/**
 * Admin: start pairing a counter. Reuses a slot whose code expired before
 * anyone paired it (its prefix never billed), otherwise takes the next prefix.
 *
 * @returns {Promise<{device: Object, code: string, expiresAt: Date}>} code is shown once
 */
async function createPairingCode({ admin, storeId, name, platform }) {
  const cleanName = validateName(name);
  validatePlatform(platform);

  for (let attempt = 1; ; attempt += 1) {
    const code = newPairingCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + POS_SECURITY.PAIRING_CODE_TTL_MS);
    const pending = {
      name: cleanName,
      platform,
      pairingCodeHash: hashToken(code),
      pairingCodeExpiresAt: expiresAt,
      createdBy: admin._id,
    };
    try {
      // 1. A never-paired slot whose code has lapsed.
      let device = await Device.findOneAndUpdate(
        { storeId, tokenHash: null, revokedAt: null, pairingCodeExpiresAt: { $lt: now } },
        { $set: pending },
        { new: true, sort: { createdAt: 1 } },
      );
      // 2. Otherwise a new prefix. The unique (storeId, seriesPrefix) index decides races.
      if (!device) {
        const used = await Device.find({ storeId }).select('seriesPrefix').lean();
        const prefix = nextFreePrefix(used.map((d) => d.seriesPrefix));
        if (!prefix) {
          throw new GraphQLError('This store has used all 99 counter slots. Contact DQ support.', {
            extensions: { code: POS_ERROR.DEVICE_LIMIT_REACHED },
          });
        }
        device = await Device.create({ storeId, seriesPrefix: prefix, ...pending });
      }
      const plain = typeof device.toObject === 'function' ? device.toObject() : device;
      await auditService.record({
        storeId,
        action: AUDIT_ACTION.DEVICE_PAIRING_CODE,
        actor: admin,
        refType: 'Device',
        refId: plain._id,
        data: { seriesPrefix: plain.seriesPrefix, platform },
      });
      return { device: publicDevice(plain), code, expiresAt };
    } catch (err) {
      if (err?.code !== 11000 || attempt >= MAX_ATTEMPTS) throw err;
    }
  }
}

/**
 * Counter: redeem a pairing code. The caller must be signed in as a member of
 * the code's store (the code is the proof the admin wants THIS counter; the
 * sign-in stops a code typed on a stranger's machine). Single use.
 *
 * @returns {Promise<{device: Object, deviceToken: string}>} token is shown once
 */
async function pairDevice({ user, code, userAgent, storagePersisted, appVersion }) {
  const invalid = () => new GraphQLError('Pairing code is wrong or has expired. Ask the admin for a new one.', {
    extensions: { code: POS_ERROR.PAIRING_CODE_INVALID },
  });
  const clean = normaliseCode(code);
  if (!clean || !user?.storeId) throw invalid();
  requireStoreMember(user, user.storeId);

  const deviceToken = newDeviceToken();
  const now = new Date();
  const set = {
    tokenHash: hashToken(deviceToken),
    pairedBy: user._id,
    pairedAt: now,
    lastSeenAt: now,
    pairingCodeHash: null,
    pairingCodeExpiresAt: null,
  };
  if (typeof userAgent === 'string') set.userAgent = userAgent.slice(0, 300);
  if (typeof storagePersisted === 'boolean') set.storagePersisted = storagePersisted;
  if (typeof appVersion === 'string') set.appVersion = appVersion.slice(0, 40);

  const device = await Device.findOneAndUpdate(
    {
      pairingCodeHash: hashToken(clean),
      pairingCodeExpiresAt: { $gt: now },
      storeId: user.storeId,
      tokenHash: null,
      revokedAt: null,
    },
    { $set: set },
    { new: true },
  );
  if (!device) throw invalid();
  const plain = typeof device.toObject === 'function' ? device.toObject() : device;

  await auditService.record({
    storeId: plain.storeId,
    action: AUDIT_ACTION.DEVICE_PAIR,
    actor: user,
    deviceId: plain._id,
    refType: 'Device',
    refId: plain._id,
    data: { seriesPrefix: plain.seriesPrefix, platform: plain.platform },
  });
  return { device: publicDevice(plain), deviceToken };
}

/** Admin: every device of the store, oldest first, without hashes. */
async function listDevices(storeId) {
  const rows = await Device.find({ storeId }).sort({ createdAt: 1 }).lean();
  return rows.map(publicDevice);
}

/**
 * Admin: revoke a device. Takes effect on its next request (requireDevice
 * reads the database every time). The token hash is kept so the counter gets
 * DEVICE_REVOKED, not DEVICE_REQUIRED. Revoking twice returns the device.
 */
async function revokeDevice({ admin, storeId, deviceId }) {
  const now = new Date();
  const device = await Device.findOneAndUpdate(
    { _id: deviceId, storeId, revokedAt: null },
    { $set: { revokedAt: now, revokedBy: admin._id, pairingCodeHash: null, pairingCodeExpiresAt: null } },
    { new: true },
  );
  if (!device) {
    const existing = await Device.findOne({ _id: deviceId, storeId }).lean();
    if (!existing) {
      throw new GraphQLError('Device not found in this store', { extensions: { code: 'NOT_FOUND' } });
    }
    return publicDevice(existing);
  }
  const plain = typeof device.toObject === 'function' ? device.toObject() : device;
  await auditService.record({
    storeId,
    action: AUDIT_ACTION.DEVICE_REVOKE,
    actor: admin,
    deviceId: plain._id,
    refType: 'Device',
    refId: plain._id,
    data: { seriesPrefix: plain.seriesPrefix, wasPaired: Boolean(plain.tokenHash) },
  });
  return publicDevice(plain);
}

module.exports = {
  createPairingCode,
  pairDevice,
  listDevices,
  revokeDevice,
  // exported for tests
  normaliseCode,
  nextFreePrefix,
  publicDevice,
};
