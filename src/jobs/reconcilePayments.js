'use strict';

/**
 * Payment reconciliation, scan-and-go part (WP-05; 07 §2.4, POS-PAY-012).
 * Render cron job: `node src/jobs/reconcilePayments.js` every 15 minutes.
 *
 *   1. Apply stored webhook events still unprocessed (same as the web process's
 *      one-minute retry loop, in case no web instance is running it).
 *   2. Ask Razorpay for every payment captured in the lookback window (default
 *      24 h, skipping the last 15 min that the webhook and client callback
 *      still own) and make sure each scan-and-go payment has its Order. This
 *      also heals a webhook Razorpay never delivered.
 *   3. Log a summary; amount mismatches and captured payments with no
 *      PendingPayment and no Order are logged as ALERT lines.
 *
 * Counter payments (UPI QR, refunds, settlements) join this job in WP-09.
 * Exit code 1 only when the job itself fails, not for findings.
 */

const DEFAULTS = Object.freeze({ lookbackHours: 24, minAgeMinutes: 15, pageSize: 100, maxPages: 50 });

/**
 * @param {Object} deps
 * @param {{payments: {all: Function}}} deps.razorpay  Razorpay SDK instance
 * @param {Object} [deps.webhookService]
 * @param {Date}   [deps.now]
 * @param {Function} [deps.log]  (level, message)
 * @returns {Promise<Object>} summary
 */
async function reconcile({
  razorpay,
  webhookService = require('../services/webhookService'),
  now = new Date(),
  log = (level, msg) => console[level === 'error' ? 'error' : 'log'](msg),
  ...opts
}) {
  const o = { ...DEFAULTS, ...opts };
  const summary = { webhookRetry: null, scanned: 0, captured: 0, outcomes: {}, unmatched: [], alerts: [] };

  summary.webhookRetry = await webhookService.processPending({ limit: 500, now });

  const from = Math.floor((now.getTime() - o.lookbackHours * 3600 * 1000) / 1000);
  const to = Math.floor((now.getTime() - o.minAgeMinutes * 60 * 1000) / 1000);

  for (let page = 0; page < o.maxPages; page += 1) {
    // eslint-disable-next-line no-await-in-loop -- Razorpay pages are sequential
    const res = await razorpay.payments.all({ from, to, count: o.pageSize, skip: page * o.pageSize });
    const items = (res && res.items) || [];
    summary.scanned += items.length;

    for (const p of items) {
      if (p.status !== 'captured' || !p.order_id) continue;
      summary.captured += 1;
      let outcome;
      try {
        // eslint-disable-next-line no-await-in-loop
        outcome = await webhookService.applyCapturedPayment({
          razorpayOrderId: p.order_id,
          razorpayPaymentId: p.id,
          amountPaise: Number.isSafeInteger(p.amount) ? p.amount : null,
          source: 'reconcile',
        });
      } catch (err) {
        outcome = 'error';
        summary.alerts.push(`error ${p.order_id}/${p.id}: ${err.message}`);
      }
      summary.outcomes[outcome] = (summary.outcomes[outcome] || 0) + 1;
      if (outcome === 'amount_mismatch') summary.alerts.push(`amount mismatch ${p.order_id}/${p.id}`);
      // No Order and no PendingPayment: a subscription payment, or a scan-and-go
      // session lost before WP-05 (TTL). Listed for a human, not retried.
      if (outcome === 'no_pending_payment') summary.unmatched.push(`${p.order_id}/${p.id}`);
    }
    if (items.length < o.pageSize) break;
  }

  log('info', `[reconcile] scanned ${summary.scanned}, captured ${summary.captured}, outcomes ${JSON.stringify(summary.outcomes)}, webhook retry ${JSON.stringify(summary.webhookRetry)}`);
  if (summary.unmatched.length) {
    log('info', `[reconcile] captured with no scan-and-go record (subscriptions or expired sessions): ${summary.unmatched.join(', ')}`);
  }
  summary.alerts.forEach((a) => log('error', `[reconcile] ALERT ${a}`));
  return summary;
}

/* istanbul ignore next -- CLI wrapper, exercised by the Render cron */
async function main() {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const Razorpay = require('razorpay');
  const logger = require('../utils/logger');
  const { MONGO_URI, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = process.env;
  if (!MONGO_URI || !RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    throw new Error('MONGO_URI, RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required');
  }
  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await reconcile({
      razorpay: new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET }),
      log: (level, msg) => logger[level](msg),
    });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error(`[reconcile] failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { reconcile, DEFAULTS };
