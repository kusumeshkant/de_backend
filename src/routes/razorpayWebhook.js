'use strict';

/**
 * POST /webhooks/razorpay (03 §5, 07 §2.2).
 *
 * Mounted in src/index.js BEFORE /graphql and with its own express.raw parser,
 * so the HMAC is computed over the exact bytes Razorpay signed. Answers as soon
 * as the event is stored (well inside Razorpay's 5 s), then processes it.
 */

const express = require('express');
const defaultService = require('../services/webhookService');
const logger = require('../utils/logger');

/**
 * @param {{service?: typeof defaultService}} [deps]  injectable for tests
 */
function createRazorpayWebhookRouter({ service = defaultService } = {}) {
  const router = express.Router();

  router.post('/', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    let result;
    try {
      result = await service.receive({
        rawBody: Buffer.isBuffer(req.body) ? req.body : null,
        signature: req.get('x-razorpay-signature'),
        eventId: req.get('x-razorpay-event-id'),
      });
    } catch (err) {
      // Could not store the event (e.g. DB down): 500 so Razorpay retries it.
      logger.error(`[webhook] could not store event: ${err.message}`);
      return res.status(500).json({ error: 'temporarily unavailable' });
    }

    res.status(result.status).json(result.body);

    if (result.eventDocId) {
      setImmediate(() => {
        service.processEvent(result.eventDocId)
          .catch((err) => logger.error(`[webhook] processing ${result.eventDocId} failed: ${err.message}`));
      });
    }
    return undefined;
  });

  return router;
}

module.exports = { createRazorpayWebhookRouter };
