'use strict';

/**
 * Razorpay webhooks (WP-05; 07 §2.2, 03 §5, POS-PAY-010…014).
 *
 *   receive()        signature check → store WebhookEvent → caller answers 200
 *   processEvent()   claims one stored event and applies it (after the 200)
 *   processPending() retry loop: unprocessed events, up to MAX_ATTEMPTS each
 *
 * Effects are idempotent: a replayed event is a duplicate row (no-op), and the
 * order path (orderService.createOrderFromCapturedPayment) builds one order
 * whatever mix of webhook, retries, reconcile job and client callback runs.
 * Logs carry event ids and Razorpay ids only, never the payload (contact data).
 */

const crypto = require('crypto');
const WebhookEvent = require('../models/WebhookEvent');
const orderService = require('./orderService');
const logger = require('../utils/logger');

const PROVIDER = 'razorpay';
const MAX_ATTEMPTS = 10;
const LOCK_MS = 60 * 1000;

/**
 * HMAC-SHA256 of the raw body with the webhook secret, hex, constant-time compare.
 * @param {Buffer} rawBody  the exact bytes Razorpay sent (never re-serialised JSON)
 * @param {string} signature X-Razorpay-Signature
 * @param {string} secret
 */
function verifySignature(rawBody, signature, secret) {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signature !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * Accept one webhook call. Never throws for bad input; throws only when the
 * event could not be stored (the route answers 500 and Razorpay retries).
 * @returns {Promise<{status: number, body: Object, eventDocId?: *}>}
 */
async function receive({ rawBody, signature, eventId, secret = process.env.RAZORPAY_WEBHOOK_SECRET, now = new Date() }) {
  if (!secret) {
    logger.error('[webhook] RAZORPAY_WEBHOOK_SECRET is not set; refusing webhook');
    return { status: 503, body: { error: 'webhook not configured' } };
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !verifySignature(rawBody, signature, secret)) {
    logger.warn(`[webhook] rejected: invalid or missing signature (event ${eventId || 'n/a'})`);
    return { status: 400, body: { error: 'invalid signature' } };
  }
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'invalid JSON' } };
  }
  if (!payload || typeof payload.event !== 'string') {
    return { status: 400, body: { error: 'missing event type' } };
  }
  // Razorpay always sends x-razorpay-event-id; the body hash is a fallback so an
  // identical replay is still deduplicated.
  const id = (typeof eventId === 'string' && eventId.trim())
    || `sha256:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;

  try {
    const ev = await WebhookEvent.create({
      provider: PROVIDER, eventId: id, type: payload.event, payload, receivedAt: now,
    });
    logger.info(`[webhook] stored ${payload.event} ${id}`);
    return { status: 200, body: { status: 'received' }, eventDocId: ev._id };
  } catch (err) {
    if (err && err.code === 11000) {
      logger.info(`[webhook] duplicate ${payload.event} ${id} ignored`);
      return { status: 200, body: { status: 'duplicate' } };
    }
    throw err;
  }
}

// ── Effects ────────────────────────────────────────────────────────────────

/**
 * What the client-callback resolver does after it creates an order, for an
 * order the webhook / reconcile path created instead: consume the discount
 * code the payment was priced with, notify the customer, refresh plan usage.
 * (Staff are notified inside orderService.) All best-effort, never throws.
 */
async function afterOrderCreated({ order, pending }) {
  // Lazy requires keep the receive path light and these services mockable.
  const { consumeDiscountCode } = require('./discountService');
  const { sendOrderConfirmation } = require('./notificationService');
  const { refreshUsageCounters } = require('./plan_limit_service');
  const User = require('../models/User');

  const tasks = [];
  if (pending && pending.discountCode) {
    tasks.push(consumeDiscountCode({
      code: pending.discountCode,
      storeId: order.storeId,
      orderId: order._id,
      grandTotal: order.grandTotal,
      originalAmount: pending.subtotal ?? null,
      discountAmount: order.discountAmount,
    }));
  }
  tasks.push((async () => {
    const user = await User.findById(order.user).select('fcmToken').lean();
    if (user && user.fcmToken) {
      await sendOrderConfirmation(user.fcmToken, { grandTotal: order.grandTotal, storeName: order._storeName ?? null });
    }
  })());
  tasks.push(refreshUsageCounters(order.storeId));
  const results = await Promise.allSettled(tasks);
  results.filter((r) => r.status === 'rejected')
    .forEach((r) => logger.error(`[webhook] after-order task failed for order ${order._id}: ${r.reason && r.reason.message}`));
}

/**
 * Make sure the order for a captured scan-and-go payment exists.
 * @returns {Promise<string>} outcome
 */
async function applyCapturedPayment({ razorpayOrderId, razorpayPaymentId, amountPaise, source }) {
  if (!razorpayOrderId) return 'ignored_no_order_id';
  const res = await orderService.createOrderFromCapturedPayment({ razorpayOrderId, razorpayPaymentId, amountPaise });
  if (res.outcome === 'order_created') {
    logger.info(`[${source}] order ${res.order._id} created for ${razorpayOrderId} (no client callback yet)`);
    await afterOrderCreated(res);
  } else if (res.outcome === 'amount_mismatch') {
    // Money captured for a different amount than the server priced: needs a human.
    logger.error(`[${source}] ALERT amount mismatch for ${razorpayOrderId}/${razorpayPaymentId}: captured ${amountPaise}, expected ${res.expectedPaise} paise; no order created`);
  }
  return res.outcome;
}

const entityOf = (payload, name) => (payload && payload.payload && payload.payload[name] && payload.payload[name].entity) || null;

/** Apply one stored event. Returns the outcome string; throws to retry later. */
async function handle(ev) {
  const payload = ev.payload || {};
  switch (ev.type) {
    case 'payment.captured':
    case 'order.paid': {
      const payment = entityOf(payload, 'payment');
      const rzpOrder = entityOf(payload, 'order');
      const razorpayOrderId = (payment && payment.order_id) || (rzpOrder && rzpOrder.id) || null;
      if (!payment) return 'ignored_no_payment';
      if (payment.currency && payment.currency !== 'INR') return 'ignored_currency';
      return applyCapturedPayment({
        razorpayOrderId,
        razorpayPaymentId: payment.id,
        amountPaise: Number.isSafeInteger(payment.amount) ? payment.amount : null,
        source: 'webhook',
      });
    }
    case 'payment.failed': {
      const payment = entityOf(payload, 'payment');
      if (!payment || !payment.order_id) return 'ignored_no_order_id';
      const marked = await orderService.markPaymentFailed({
        razorpayOrderId: payment.order_id,
        razorpayPaymentId: payment.id || null,
        reason: payment.error_description || payment.error_code || null,
      });
      return marked ? 'marked_failed' : 'ignored_not_pending';
    }
    // qr_code.credited and refund.* get handlers with counter payments (WP-09).
    default:
      return 'unhandled';
  }
}

/**
 * Claim and apply one event. Safe to call concurrently and repeatedly: the
 * claim (attempts + lockedUntil) lets only one worker run it at a time.
 * @returns {Promise<string|null>} outcome, 'error', or null when not claimable
 */
async function processEvent(eventDocId, { now = new Date() } = {}) {
  const ev = await WebhookEvent.findOneAndUpdate(
    {
      _id: eventDocId,
      processedAt: null,
      attempts: { $lt: MAX_ATTEMPTS },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
    },
    { $inc: { attempts: 1 }, $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true },
  );
  if (!ev) return null;

  try {
    const outcome = await handle(ev);
    await WebhookEvent.updateOne(
      { _id: ev._id },
      { $set: { processedAt: new Date(), outcome, error: null, lockedUntil: null } },
    );
    return outcome;
  } catch (err) {
    const message = (err && err.message) || String(err);
    await WebhookEvent.updateOne({ _id: ev._id }, { $set: { error: message, lockedUntil: null } });
    if (ev.attempts >= MAX_ATTEMPTS) {
      logger.error(`[webhook] ALERT ${ev.type} ${ev.eventId} failed ${ev.attempts} times, giving up: ${message}`);
    } else {
      logger.warn(`[webhook] ${ev.type} ${ev.eventId} attempt ${ev.attempts} failed, will retry: ${message}`);
    }
    return 'error';
  }
}

/**
 * Retry loop body: apply every unprocessed event that is not locked, oldest
 * first. Run every minute in the web process and by the reconcile cron.
 * @returns {Promise<{tried: number, outcomes: Object<string, number>}>}
 */
async function processPending({ limit = 50, now = new Date() } = {}) {
  const rows = await WebhookEvent.find({
    processedAt: null,
    attempts: { $lt: MAX_ATTEMPTS },
    $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
  }).sort({ receivedAt: 1 }).limit(limit).select('_id').lean();

  const outcomes = {};
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- one at a time keeps DB load flat
    const outcome = await processEvent(row._id, { now });
    if (outcome !== null) outcomes[outcome] = (outcomes[outcome] || 0) + 1;
  }
  return { tried: rows.length, outcomes };
}

module.exports = {
  PROVIDER,
  MAX_ATTEMPTS,
  LOCK_MS,
  verifySignature,
  receive,
  handle,
  processEvent,
  processPending,
  applyCapturedPayment,
  afterOrderCreated,
};
