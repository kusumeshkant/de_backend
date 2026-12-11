'use strict';

const mongoose = require('mongoose');
const { APPROVAL_ACTION, POS_SECURITY } = require('../constants/pos');

/**
 * ApprovalGrant — a single-use manager approval (02 §2.14, 11 §4).
 *
 * Bound to action + store + device + contextHash (sha256 of the canonical JSON
 * of the approved context, e.g. { amountPaise: 50000 }), valid 5 minutes, used
 * once: the consuming mutation does one findOneAndUpdate on all of those with
 * usedAt null. Not a legal document: TTL deletes it a day after expiry; the
 * AuditEvent (approval.granted / approval.used) is the permanent record.
 */
const approvalGrantSchema = new mongoose.Schema({
  tokenHash:   { type: String, required: true },           // sha256 of the 128-bit grant token
  storeId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true },
  deviceId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true },
  action:      { type: String, enum: Object.values(APPROVAL_ACTION), required: true },
  contextHash: { type: String, required: true },
  approverId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  method:      { type: String, enum: ['pin', 'push'], required: true },
  expiresAt:   { type: Date, required: true },
  usedAt:      { type: Date, default: null },
}, { timestamps: true });

approvalGrantSchema.index({ tokenHash: 1 }, { unique: true });
approvalGrantSchema.index({ expiresAt: 1 }, { expireAfterSeconds: POS_SECURITY.APPROVAL_GRANT_KEEP_S });

module.exports = mongoose.models.ApprovalGrant || mongoose.model('ApprovalGrant', approvalGrantSchema);
