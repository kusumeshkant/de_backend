'use strict';

const mongoose = require('mongoose');

/**
 * AuditEvent — append-only, hash-chained per store (02 §2.12, 11 POS-SEC-010/011).
 *
 *   seq   1, 2, 3, … per store (unique with storeId)
 *   hash  sha256(prevHash + canonicalJSON(event fields)); prevHash of seq 1 is 64 zeros
 *
 * Write ONLY through services/auditService.record, which computes seq and the
 * chain. There is no update or delete path: the hooks below refuse every
 * Mongoose update/delete/replace, and save() on an existing document. A change
 * made directly in the database is caught by auditService.verifyChain
 * (scripts/verify_audit_chain.js). No TTL (02: no TTL on audit records).
 */
const auditEventSchema = new mongoose.Schema({
  storeId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true },
  seq:       { type: Number, required: true, min: 1 },
  at:        { type: Date, required: true },                  // part of the hash (createdAt is not)
  actorId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  actorRole: { type: String, default: null },
  deviceId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
  action:    { type: String, required: true },                // 'device.pair', 'invoice.issue', …
  refType:   { type: String, default: null },
  refId:     { type: mongoose.Schema.Types.ObjectId, default: null },
  data:      { type: mongoose.Schema.Types.Mixed, default: null }, // small, no personal data
  prevHash:  { type: String, required: true },
  hash:      { type: String, required: true },
}, { timestamps: true, minimize: false });

auditEventSchema.index({ storeId: 1, seq: 1 }, { unique: true });
// Activity screen (POS-SEC-013): by person / action, newest first.
auditEventSchema.index({ storeId: 1, actorId: 1, at: -1 });
auditEventSchema.index({ storeId: 1, action: 1, at: -1 });

function refuse(next) {
  next(new Error('AuditEvent is append-only: no update or delete path'));
}
for (const op of [
  'updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove',
]) {
  auditEventSchema.pre(op, refuse);
}
auditEventSchema.pre('save', function onlyInsert(next) {
  if (!this.isNew) return refuse(next);
  return next();
});

module.exports = mongoose.models.AuditEvent || mongoose.model('AuditEvent', auditEventSchema);
