'use strict';

const mongoose = require('mongoose');

/**
 * WebhookEvent — every signed webhook call we accepted (02 §2.13, 07 §2.2).
 *
 * Stored before we answer 200, so a crash after the answer loses nothing: the
 * retry loop picks up rows with processedAt null. The unique (provider, eventId)
 * index makes a replayed event a no-op. Append-only; retention 2 years, no TTL
 * (02: no TTL on legal/audit records).
 */
const webhookEventSchema = new mongoose.Schema({
  provider:    { type: String, enum: ['razorpay'], required: true },
  eventId:     { type: String, required: true },     // x-razorpay-event-id (or sha256 of the body)
  type:        { type: String, required: true },     // 'payment.captured', 'order.paid', …
  payload:     { type: mongoose.Schema.Types.Mixed, required: true },
  receivedAt:  { type: Date, required: true },
  processedAt: { type: Date, default: null },
  outcome:     { type: String, default: null },      // 'order_created', 'order_exists', 'unhandled', …
  error:       { type: String, default: null },      // last processing error, if any
  attempts:    { type: Number, default: 0 },
  lockedUntil: { type: Date, default: null },        // a worker holds the event until then
}, { timestamps: true });

webhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
// Retry scan: unprocessed events, oldest first.
webhookEventSchema.index({ processedAt: 1, receivedAt: 1 });

module.exports = mongoose.models.WebhookEvent || mongoose.model('WebhookEvent', webhookEventSchema);
