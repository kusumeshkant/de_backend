'use strict';

/**
 * auditService — the one way to write an AuditEvent (11 POS-SEC-010/011).
 *
 * Each store has its own chain: event n stores prevHash = hash of event n-1
 * (64 zeros for n = 1) and hash = sha256(prevHash + canonicalJSON(fields)).
 * Editing, deleting or inserting an event anywhere breaks every later link,
 * and verifyChain reports the first broken seq.
 *
 * Concurrency: seq comes from the newest event + 1, and the unique
 * (storeId, seq) index decides races. Outside a transaction a collision is
 * retried here. Inside a transaction the snapshot cannot see the winner, so
 * the duplicate-key error is labelled TransientTransactionError and the
 * caller's session.withTransaction() retries the whole bill (19 §4.1.7).
 *
 * Also re-exports the older product-change helpers of auditLogService so POS
 * code has one audit import (19 §7 WP-07: "wraps auditLogService").
 */

const crypto = require('crypto');
const AuditEvent = require('../models/AuditEvent');
const auditLogService = require('./auditLogService');
const { Roles } = require('../constants/roles');
const { POS_SECURITY } = require('../constants/pos');

const GENESIS_HASH = '0'.repeat(64);
// N writers colliding on one store settle in at most N rounds (one wins each).
const MAX_ATTEMPTS = 20;
const backoff = (attempt) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 5 * attempt)));
const VERIFY_BATCH = 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function isObjectId(v) {
  return v != null && typeof v === 'object'
    && (v._bsontype === 'ObjectId' || v._bsontype === 'ObjectID')
    && typeof v.toHexString === 'function';
}

/**
 * Deterministic JSON: object keys sorted, undefined members dropped,
 * ObjectId → 24-char hex, Date → ISO string. A value read back from MongoDB
 * therefore serialises exactly like the value that was written.
 */
function canonicalJSON(value) {
  if (value === undefined || value === null) return 'null';
  if (isObjectId(value)) return JSON.stringify(value.toHexString());
  if (value instanceof Date || Object.prototype.toString.call(value) === '[object Date]') {
    return JSON.stringify(new Date(value.getTime()).toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJSON(v))).join(',')}]`;
  }
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonicalJSON: non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Buffer.isBuffer(value)) throw new Error('canonicalJSON: Buffer not supported');
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(',')}}`;
    }
    default:
      throw new Error(`canonicalJSON: unsupported type ${typeof value}`);
  }
}

/** The fields covered by the hash, normalised so stored and fresh values agree. */
function hashedFields(e) {
  return {
    storeId:   e.storeId ?? null,
    seq:       e.seq,
    at:        e.at,
    actorId:   e.actorId ?? null,
    actorRole: e.actorRole ?? null,
    deviceId:  e.deviceId ?? null,
    action:    e.action,
    refType:   e.refType ?? null,
    refId:     e.refId ?? null,
    data:      e.data ?? null,
  };
}

function computeHash(prevHash, event) {
  return sha256(prevHash + canonicalJSON(hashedFields(event)));
}

/** Most privileged role of a user, for AuditEvent.actorRole. */
function primaryRole(user) {
  const roles = user?.roles || [];
  for (const r of [Roles.PLATFORM_ADMIN, Roles.ADMIN, Roles.MANAGER, Roles.CASHIER, Roles.STAFF, Roles.CUSTOMER]) {
    if (roles.includes(r)) return r;
  }
  return null;
}

/**
 * Append one event to the store's chain.
 *
 * @param {Object} e
 * @param {string|ObjectId} e.storeId
 * @param {string} e.action             'device.pair', 'invoice.issue', …
 * @param {Object} [e.actor]            User doc; sets actorId + actorRole
 * @param {string|ObjectId} [e.deviceId]
 * @param {string} [e.refType]
 * @param {string|ObjectId} [e.refId]
 * @param {Object} [e.data]             small, no personal data (≤ 2 KB canonical)
 * @param {{session?: import('mongoose').ClientSession}} [opts]
 * @returns {Promise<Object>} the stored event
 */
async function record(e, { session = null } = {}) {
  if (!e || !e.storeId) throw new Error('auditService.record: storeId is required');
  if (!e.action || typeof e.action !== 'string') throw new Error('auditService.record: action is required');
  const data = e.data ?? null;
  if (data !== null && Buffer.byteLength(canonicalJSON(data), 'utf8') > POS_SECURITY.AUDIT_DATA_MAX_BYTES) {
    throw new Error(`auditService.record: data over ${POS_SECURITY.AUDIT_DATA_MAX_BYTES} bytes`);
  }

  const base = {
    storeId:   e.storeId,
    at:        new Date(),
    actorId:   e.actor?._id ?? null,
    actorRole: e.actor ? primaryRole(e.actor) : null,
    deviceId:  e.deviceId ?? null,
    action:    e.action,
    refType:   e.refType ?? null,
    refId:     e.refId ?? null,
    data,
  };

  for (let attempt = 1; ; attempt += 1) {
    const last = await AuditEvent.findOne({ storeId: e.storeId })
      .sort({ seq: -1 })
      .select('seq hash')
      .session(session)
      .lean();
    const seq = (last?.seq ?? 0) + 1;
    const prevHash = last?.hash ?? GENESIS_HASH;
    const event = { ...base, seq, prevHash };
    event.hash = computeHash(prevHash, event);
    try {
      const doc = new AuditEvent(event);
      await doc.save({ session });
      return typeof doc.toObject === 'function' ? doc.toObject() : { ...event, _id: doc._id };
    } catch (err) {
      if (err?.code !== 11000) throw err;
      if (session) {
        // Our transaction's snapshot cannot see the event that took this seq:
        // let withTransaction retry the whole unit of work.
        if (typeof err.addErrorLabel === 'function') err.addErrorLabel('TransientTransactionError');
        throw err;
      }
      if (attempt >= MAX_ATTEMPTS) throw err;
      await backoff(attempt);
    }
  }
}

/**
 * Walk one store's chain from seq 1.
 * @returns {Promise<{ok: boolean, count: number, lastSeq: number,
 *                    brokenAtSeq: number|null, reason: string|null}>}
 */
async function verifyChain(storeId) {
  let expectedSeq = 1;
  let prevHash = GENESIS_HASH;
  let count = 0;
  for (;;) {
    const batch = await AuditEvent.find({ storeId, seq: { $gte: expectedSeq } })
      .sort({ seq: 1 })
      .limit(VERIFY_BATCH)
      .lean();
    if (batch.length === 0) break;
    for (const ev of batch) {
      const fail = (reason) => ({ ok: false, count, lastSeq: expectedSeq - 1, brokenAtSeq: expectedSeq, reason });
      if (ev.seq !== expectedSeq) return fail(`missing seq ${expectedSeq} (next is ${ev.seq})`);
      if (ev.prevHash !== prevHash) return fail('prevHash does not match the previous event');
      if (computeHash(ev.prevHash, ev) !== ev.hash) return fail('hash does not match the event content');
      prevHash = ev.hash;
      expectedSeq += 1;
      count += 1;
    }
    if (batch.length < VERIFY_BATCH) break;
  }
  return { ok: true, count, lastSeq: expectedSeq - 1, brokenAtSeq: null, reason: null };
}

module.exports = {
  record,
  verifyChain,
  canonicalJSON,
  computeHash,
  primaryRole,
  GENESIS_HASH,
  // Older product-change helpers, one import for audit code.
  ...auditLogService,
};
