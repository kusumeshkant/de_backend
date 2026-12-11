'use strict';

const mongoose = require('mongoose');
const { DEVICE_PLATFORM } = require('../constants/pos');

/**
 * Device — one paired POS counter: one installed PWA (browser profile) or one
 * Android app install (02 §2.2, 11 POS-SEC-007…009).
 *
 * Life cycle (no status field; derived, so it cannot disagree with the data):
 *   pending  tokenHash null, pairingCodeHash set  (admin made a code, 10 min)
 *   active   tokenHash set,  revokedAt null       (19 §4.1.4 "status: active")
 *   revoked  revokedAt set                        (fails immediately, forever)
 *
 * seriesPrefix (C1, C2, …) names the device's invoice series, so a prefix is
 * never reused: a re-installed counter pairs as a new device with a new prefix
 * and the old one stays revoked. Only hashes are stored, never the token or
 * the pairing code.
 */
const deviceSchema = new mongoose.Schema({
  storeId:      { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true },
  name:         { type: String, required: true, trim: true, maxlength: 40 },   // 'Counter 1'
  seriesPrefix: { type: String, required: true, match: /^[A-Z][A-Z0-9]{0,2}$/ },
  platform:     { type: String, enum: Object.values(DEVICE_PLATFORM), required: true },
  userAgent:    { type: String, maxlength: 300 },
  storagePersisted: { type: Boolean, default: null },   // PWA offline safety (13 POS-OFF-013)
  appVersion:   { type: String, maxlength: 40 },

  // Pairing (pending state). sha256 of the 8-character code.
  pairingCodeHash:      { type: String, default: null },
  pairingCodeExpiresAt: { type: Date, default: null },
  createdBy:            { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  // Active state. sha256 of the device token returned once by pairDevice.
  tokenHash:  { type: String, default: null },
  pairedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  pairedAt:   { type: Date, default: null },
  lastSeenAt: { type: Date, default: null },
  lastSyncAt: { type: Date, default: null },

  revokedAt:  { type: Date, default: null },
  revokedBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

deviceSchema.index({ storeId: 1, seriesPrefix: 1 }, { unique: true });
deviceSchema.index(
  { tokenHash: 1 },
  { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } },
);
deviceSchema.index(
  { pairingCodeHash: 1 },
  { unique: true, partialFilterExpression: { pairingCodeHash: { $type: 'string' } } },
);

module.exports = mongoose.models.Device || mongoose.model('Device', deviceSchema);
