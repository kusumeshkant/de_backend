'use strict';

/**
 * WP-05 — Razorpay webhooks, end to end over HTTP.
 *
 *   TC-11 (17): webhook replay ×5 → one effect; bad signature → 400, no change.
 *   TC-12 (17): scan-and-go paid, no client callback → the order comes from the webhook.
 *
 * Real route + webhookService + orderService; models are in-memory
 * (tests/helpers/memoryModel.js). The invoice half of TC-12 arrives with
 * invoices in WP-06; today the scan-and-go result is the Order.
 */

const crypto = require('crypto');
const express = require('express');

const SECRET = 'whsec_test_only_not_a_real_secret';

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/WebhookEvent', () => require('./helpers/memoryModel').createModel({
  name: 'WebhookEvent',
  unique: [(d) => `${d.provider}|${d.eventId}`],
  defaults: () => ({ processedAt: null, outcome: null, error: null, attempts: 0, lockedUntil: null }),
}));
jest.mock('../src/models/PendingPayment', () => require('./helpers/memoryModel').createModel({
  name: 'PendingPayment', unique: [(d) => d.razorpayOrderId],
}));
jest.mock('../src/models/Order', () => require('./helpers/memoryModel').createModel({
  name: 'Order', unique: [(d) => d.razorpayOrderId || null],
}));
jest.mock('../src/models/Product', () => require('./helpers/memoryModel').createModel({ name: 'Product' }));
jest.mock('../src/models/User', () => require('./helpers/memoryModel').createModel({ name: 'User' }));
jest.mock('../src/models/Store', () => ({ findById: jest.fn().mockResolvedValue({ name: 'Style Studio', storeCode: 'S01' }) }));
jest.mock('../src/models/CartCheckEvent', () => ({ findOneAndUpdate: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/services/notificationService', () => ({
  sendNewOrderToStaff: jest.fn().mockResolvedValue(),
  sendOrderConfirmation: jest.fn().mockResolvedValue(),
}));
jest.mock('../src/services/discountService', () => ({ consumeDiscountCode: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/services/plan_limit_service', () => ({ refreshUsageCounters: jest.fn().mockResolvedValue() }));

const WebhookEvent = require('../src/models/WebhookEvent');
const PendingPayment = require('../src/models/PendingPayment');
const Order = require('../src/models/Order');
const Product = require('../src/models/Product');
const User = require('../src/models/User');
const notifications = require('../src/services/notificationService');
const discountService = require('../src/services/discountService');
const planLimits = require('../src/services/plan_limit_service');
const logger = require('../src/utils/logger');
const orderService = require('../src/services/orderService');
const webhookService = require('../src/services/webhookService');
const { createRazorpayWebhookRouter } = require('../src/routes/razorpayWebhook');
const { tick } = require('./helpers/memoryModel');

// ── HTTP harness ────────────────────────────────────────────────────────────
let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use('/webhooks/razorpay', createRazorpayWebhookRouter());
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const sign = (body, secret = SECRET) => crypto.createHmac('sha256', secret).update(body).digest('hex');

async function post(body, { signature = sign(body), eventId = 'evt_1', contentType = 'application/json' } = {}) {
  const headers = { 'content-type': contentType };
  if (signature !== null) headers['x-razorpay-signature'] = signature;
  if (eventId !== null) headers['x-razorpay-event-id'] = eventId;
  const res = await fetch(`${baseUrl}/webhooks/razorpay`, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json() };
}

/** Wait until every stored event has been processed (or given up on). */
async function settle() {
  for (let i = 0; i < 200; i += 1) {
    await tick();
    if (WebhookEvent.rows.every((e) => e.processedAt || e.attempts >= webhookService.MAX_ATTEMPTS || (e.error && !e.lockedUntil))) {
      // let the post-processing updateOne land
      await tick(); await tick();
      return;
    }
  }
  throw new Error('webhook events did not settle');
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const RZP_ORDER = 'order_TEST123';
const RZP_PAYMENT = 'pay_TEST456';
const USER_ID = 'user-1';
const STORE_ID = 'store-1';

function seed({ pending = {}, orders = [] } = {}) {
  WebhookEvent.reset();
  PendingPayment.reset([{
    razorpayOrderId: RZP_ORDER,
    userId: USER_ID,
    storeId: STORE_ID,
    items: [{ barcode: '8900000000011', name: 'Shirt', price: 999, mrp: 999, quantity: 2 }],
    subtotal: 1998,
    discountAmount: 100,
    total: 1608.47,
    tax: 289.53,
    serverTotal: 1898,
    amountPaise: 189800,
    discountCode: 'SAVE100',
    status: 'pending',
    razorpayPaymentId: null,
    consumedAt: null,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    ...pending,
  }]);
  Order.reset(orders);
  Product.reset([{ barcode: '8900000000011', storeId: STORE_ID, stock: 5, isAvailable: true }]);
  User.reset([{ _id: USER_ID, fcmToken: 'fcm-token-1' }]);
  jest.clearAllMocks();
}

function capturedEvent({ type = 'payment.captured', amount = 189800, orderId = RZP_ORDER, paymentId = RZP_PAYMENT } = {}) {
  const payment = { entity: { id: paymentId, entity: 'payment', amount, currency: 'INR', status: 'captured', order_id: orderId, email: 'shopper@example.com', contact: '+919999999999' } };
  const payload = type === 'order.paid'
    ? { payment, order: { entity: { id: orderId, status: 'paid', amount } } }
    : { payment };
  return JSON.stringify({ entity: 'event', account_id: 'acc_TEST', event: type, contains: Object.keys(payload), payload, created_at: 1765110000 });
}

const pendingRow = () => PendingPayment.rows[0];

beforeEach(() => {
  process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;
  seed();
});
afterEach(() => { delete process.env.RAZORPAY_WEBHOOK_SECRET; });

// ── TC-12 ───────────────────────────────────────────────────────────────────
describe('TC-12: paid scan-and-go with no client callback → order from the webhook', () => {
  test('payment.captured creates the order from the PendingPayment', async () => {
    const res = await post(capturedEvent());
    expect(res).toEqual({ status: 200, body: { status: 'received' } });
    await settle();

    expect(Order.rows).toHaveLength(1);
    const order = Order.rows[0];
    expect(order).toMatchObject({
      user: USER_ID, storeId: STORE_ID, razorpayOrderId: RZP_ORDER, razorpayPaymentId: RZP_PAYMENT,
      grandTotal: 1898, total: 1608.47, tax: 289.53, discountAmount: 100,
      paymentStatus: 'success', status: 'pending',
    });
    expect(order.items).toEqual(pendingRow().items);
    expect(typeof order.exitCode).toBe('string');

    // PendingPayment consumed and kept for audit (POS-PAY-014).
    expect(pendingRow()).toMatchObject({ status: 'consumed', razorpayPaymentId: RZP_PAYMENT });
    expect(pendingRow()).not.toHaveProperty('expiresAt');
    expect(pendingRow().capturedAt).toBeInstanceOf(Date);

    // Same side effects as the client callback: stock, discount, customer, staff, usage.
    expect(Product.rows[0].stock).toBe(3);
    expect(discountService.consumeDiscountCode).toHaveBeenCalledWith(expect.objectContaining({
      code: 'SAVE100', storeId: STORE_ID, grandTotal: 1898, originalAmount: 1998, discountAmount: 100,
    }));
    expect(notifications.sendOrderConfirmation).toHaveBeenCalledWith('fcm-token-1', { grandTotal: 1898, storeName: 'Style Studio' });
    expect(notifications.sendNewOrderToStaff).toHaveBeenCalledTimes(1);
    expect(planLimits.refreshUsageCounters).toHaveBeenCalledWith(STORE_ID);

    expect(WebhookEvent.rows[0]).toMatchObject({ type: 'payment.captured', eventId: 'evt_1', outcome: 'order_created', attempts: 1, error: null });
    expect(WebhookEvent.rows[0].processedAt).toBeInstanceOf(Date);
  });

  test('order.paid alone also creates the order', async () => {
    await post(capturedEvent({ type: 'order.paid' }), { eventId: 'evt_paid' });
    await settle();
    expect(Order.rows).toHaveLength(1);
    expect(WebhookEvent.rows[0].outcome).toBe('order_created');
  });

  test('the late client callback then returns the same order, with no second effects', async () => {
    await post(capturedEvent());
    await settle();
    jest.clearAllMocks();

    const order = await orderService.createOrder({
      userId: USER_ID, razorpayOrderId: RZP_ORDER, razorpayPaymentId: RZP_PAYMENT, razorpaySignature: 'sig',
    });
    expect(String(order._id)).toBe(String(Order.rows[0]._id));
    expect(Order.rows).toHaveLength(1);
    expect(Product.rows[0].stock).toBe(3);
    expect(notifications.sendNewOrderToStaff).not.toHaveBeenCalled();
  });

  test('client callback first → the webhook finds the order and does nothing', async () => {
    await orderService.createOrder({ userId: USER_ID, razorpayOrderId: RZP_ORDER, razorpayPaymentId: RZP_PAYMENT, razorpaySignature: 'sig' });
    jest.clearAllMocks();
    await post(capturedEvent());
    await settle();
    expect(Order.rows).toHaveLength(1);
    expect(Product.rows[0].stock).toBe(3);
    expect(WebhookEvent.rows[0].outcome).toBe('order_exists');
    expect(discountService.consumeDiscountCode).not.toHaveBeenCalled();
    expect(notifications.sendOrderConfirmation).not.toHaveBeenCalled();
  });

  test('webhook and client callback at the same moment → exactly one order', async () => {
    const [, clientOrder] = await Promise.all([
      post(capturedEvent()),
      orderService.createOrder({ userId: USER_ID, razorpayOrderId: RZP_ORDER, razorpayPaymentId: RZP_PAYMENT, razorpaySignature: 'sig' })
        .catch((e) => e),
    ]);
    await settle();
    // The webhook may hit ORDER_IN_PROGRESS while the client writes; the retry loop then settles it.
    await webhookService.processPending({ now: new Date(Date.now() + 5 * 60 * 1000) });
    expect(Order.rows).toHaveLength(1);
    expect(Product.rows[0].stock).toBe(3);
    if (!(clientOrder instanceof Error)) expect(String(clientOrder._id)).toBe(String(Order.rows[0]._id));
  });

  test('a failed attempt, then a captured retry on the same Razorpay order → order', async () => {
    const failed = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: {
      id: 'pay_FAILED', order_id: RZP_ORDER, status: 'failed', error_description: 'Payment declined by bank' } } } });
    await post(failed, { eventId: 'evt_failed' });
    await settle();
    expect(pendingRow()).toMatchObject({ status: 'failed', lastFailedPaymentId: 'pay_FAILED', lastPaymentError: 'Payment declined by bank' });
    expect(pendingRow()).not.toHaveProperty('expiresAt');

    await post(capturedEvent(), { eventId: 'evt_captured' });
    await settle();
    expect(Order.rows).toHaveLength(1);
    expect(pendingRow().status).toBe('consumed');
  });
});

// ── TC-11 ───────────────────────────────────────────────────────────────────
describe('TC-11: replays and bad signatures', () => {
  test('the same event delivered 5 times → one stored event, one order', async () => {
    const body = capturedEvent();
    const replies = [];
    for (let i = 0; i < 5; i += 1) replies.push(await post(body, { eventId: 'evt_same' }));
    await settle();
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(replies.map((r) => r.body.status)).toEqual(['received', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(WebhookEvent.rows).toHaveLength(1);
    expect(Order.rows).toHaveLength(1);
    expect(Product.rows[0].stock).toBe(3);
    expect(discountService.consumeDiscountCode).toHaveBeenCalledTimes(1);
  });

  test('5 concurrent deliveries of the same event → one effect', async () => {
    const body = capturedEvent();
    const replies = await Promise.all([1, 2, 3, 4, 5].map(() => post(body, { eventId: 'evt_burst' })));
    await settle();
    expect(replies.every((r) => r.status === 200)).toBe(true);
    expect(replies.filter((r) => r.body.status === 'received')).toHaveLength(1);
    expect(Order.rows).toHaveLength(1);
    expect(Product.rows[0].stock).toBe(3);
  });

  test('payment.captured + order.paid + Razorpay retries with new event ids → still one order', async () => {
    for (const [i, type] of ['payment.captured', 'order.paid', 'payment.captured', 'order.paid', 'payment.captured'].entries()) {
      await post(capturedEvent({ type }), { eventId: `evt_${i}` });
    }
    await settle();
    expect(WebhookEvent.rows).toHaveLength(5);
    expect(Order.rows).toHaveLength(1);
    expect(WebhookEvent.rows.map((e) => e.outcome).sort()).toEqual(
      ['order_created', 'order_exists', 'order_exists', 'order_exists', 'order_exists']);
    expect(Product.rows[0].stock).toBe(3);
  });

  test('a duplicate event id without the header is still deduplicated (body hash)', async () => {
    const body = capturedEvent();
    const a = await post(body, { eventId: null });
    const b = await post(body, { eventId: null });
    await settle();
    expect([a.body.status, b.body.status]).toEqual(['received', 'duplicate']);
    expect(WebhookEvent.rows[0].eventId).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  const unchanged = () => {
    expect(WebhookEvent.rows).toHaveLength(0);
    expect(Order.rows).toHaveLength(0);
    expect(pendingRow().status).toBe('pending');
    expect(pendingRow().expiresAt).toBeInstanceOf(Date);
    expect(Product.rows[0].stock).toBe(5);
  };

  test.each([
    ['wrong secret', (body) => ({ signature: sign(body, 'someone-elses-secret') })],
    ['missing signature', () => ({ signature: null })],
    ['not hex', () => ({ signature: 'z'.repeat(64) })],
    ['short signature', (body) => ({ signature: sign(body).slice(0, 40) })],
    ['empty signature', () => ({ signature: '' })],
  ])('%s → 400 and no state change', async (_name, opts) => {
    const body = capturedEvent();
    const res = await post(body, opts(body));
    expect(res).toEqual({ status: 400, body: { error: 'invalid signature' } });
    await settle();
    unchanged();
  });

  test('tampered body (amount changed after signing) → 400 and no state change', async () => {
    const original = capturedEvent();
    const tampered = original.replace('"amount":189800', '"amount":100');
    expect(tampered).not.toBe(original);
    const res = await post(tampered, { signature: sign(original) });
    expect(res.status).toBe(400);
    await settle();
    unchanged();
  });

  test('re-serialised JSON (whitespace changed) fails: the HMAC is over the raw bytes', async () => {
    const original = capturedEvent();
    const reformatted = JSON.stringify(JSON.parse(original), null, 2);
    expect((await post(reformatted, { signature: sign(original) })).status).toBe(400);
    unchanged();
  });

  test('wrong content type → body is not read raw → 400', async () => {
    const body = capturedEvent();
    expect((await post(body, { contentType: 'text/plain' })).status).toBe(400);
    unchanged();
  });

  test('no webhook secret configured → 503, nothing stored', async () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    expect((await post(capturedEvent())).status).toBe(503);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/RAZORPAY_WEBHOOK_SECRET is not set/));
    unchanged();
  });

  test('signed but not JSON / no event type → 400', async () => {
    expect((await post('not json')).body).toEqual({ error: 'invalid JSON' });
    expect((await post('{"payload":{}}')).body).toEqual({ error: 'missing event type' });
    expect(WebhookEvent.rows).toHaveLength(0);
  });

  test('storage failure → 500 so Razorpay retries; nothing processed', async () => {
    WebhookEvent.create.mockRejectedValueOnce(new Error('connection reset'));
    const res = await post(capturedEvent());
    expect(res).toEqual({ status: 500, body: { error: 'temporarily unavailable' } });
    expect(Order.rows).toHaveLength(0);
  });

  test('logs never contain the payload (customer contact details)', async () => {
    await post(capturedEvent());
    await settle();
    const logged = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].flat().join('\n');
    expect(logged).not.toMatch(/shopper@example\.com|9999999999/);
  });
});

// ── Other events and safety rules ────────────────────────────────────────────
describe('event handling rules', () => {
  test('captured amount ≠ priced amount → no order, ALERT, event closed', async () => {
    await post(capturedEvent({ amount: 100 }));
    await settle();
    expect(Order.rows).toHaveLength(0);
    expect(WebhookEvent.rows[0].outcome).toBe('amount_mismatch');
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/ALERT amount mismatch .*captured 100, expected 189800/));
    expect(pendingRow().status).toBe('pending');
  });

  test('legacy PendingPayment without amountPaise is checked against serverTotal', async () => {
    seed({ pending: { amountPaise: undefined } });
    await post(capturedEvent({ amount: 189800 }));
    await settle();
    expect(Order.rows).toHaveLength(1);
  });

  test('payment for something that is not scan-and-go (subscription) → no_pending_payment', async () => {
    await post(capturedEvent({ orderId: 'order_SUBSCRIPTION' }));
    await settle();
    expect(Order.rows).toHaveLength(0);
    expect(WebhookEvent.rows[0].outcome).toBe('no_pending_payment');
  });

  test.each([
    ['qr_code.credited', 'unhandled'],
    ['refund.processed', 'unhandled'],
    ['subscription.charged', 'unhandled'],
  ])('%s → stored and closed as %s (handlers arrive in WP-09)', async (type, outcome) => {
    await post(JSON.stringify({ event: type, payload: {} }), { eventId: `evt_${type}` });
    await settle();
    expect(WebhookEvent.rows[0]).toMatchObject({ type, outcome });
  });

  test.each([
    ['captured without payment entity', { event: 'payment.captured', payload: {} }, 'ignored_no_payment'],
    ['captured without order id', { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_X', amount: 1, currency: 'INR' } } } }, 'ignored_no_order_id'],
    ['captured in USD', { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_X', amount: 1, currency: 'USD', order_id: RZP_ORDER } } } }, 'ignored_currency'],
    ['failed without order id', { event: 'payment.failed', payload: { payment: { entity: { id: 'pay_X' } } } }, 'ignored_no_order_id'],
  ])('%s → %s', async (_n, body, outcome) => {
    await post(JSON.stringify(body));
    await settle();
    expect(WebhookEvent.rows[0].outcome).toBe(outcome);
    expect(Order.rows).toHaveLength(0);
  });

  test('payment.failed after the order exists does not touch the consumed record', async () => {
    await orderService.createOrder({ userId: USER_ID, razorpayOrderId: RZP_ORDER, razorpayPaymentId: RZP_PAYMENT, razorpaySignature: 's' });
    await post(JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_LATE', order_id: RZP_ORDER } } } }));
    await settle();
    expect(WebhookEvent.rows[0].outcome).toBe('ignored_not_pending');
    expect(pendingRow().status).toBe('consumed');
  });
});

describe('claims, takeover and retries', () => {
  test('a claim whose writer died (consumed > 2 min ago, no order) is taken over', async () => {
    seed({ pending: { status: 'consumed', consumedAt: new Date(Date.now() - 5 * 60 * 1000), expiresAt: undefined } });
    await post(capturedEvent());
    await settle();
    expect(Order.rows).toHaveLength(1);
    expect(WebhookEvent.rows[0].outcome).toBe('order_created');
  });

  test('a fresh claim by another writer → error now, order later via the retry loop', async () => {
    seed({ pending: { status: 'consumed', consumedAt: new Date(), expiresAt: undefined } });
    await post(capturedEvent());
    await settle();
    expect(WebhookEvent.rows[0]).toMatchObject({ processedAt: null, attempts: 1, error: 'Another request is writing this order.' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/attempt 1 failed, will retry/));

    // Three minutes on, the other writer is presumed dead: the retry takes over.
    pendingRow().consumedAt = new Date(Date.now() - 3 * 60 * 1000);
    const result = await webhookService.processPending();
    expect(result).toEqual({ tried: 1, outcomes: { order_created: 1 } });
    expect(Order.rows).toHaveLength(1);
  });

  test('processing errors are retried up to MAX_ATTEMPTS, then an ALERT', async () => {
    const spy = jest.spyOn(orderService, 'createOrderFromCapturedPayment').mockRejectedValue(new Error('db timeout'));
    await post(capturedEvent());
    await settle();
    for (let i = 1; i < webhookService.MAX_ATTEMPTS + 2; i += 1) {
      await webhookService.processPending({ now: new Date(Date.now() + i * 120000) });
    }
    expect(WebhookEvent.rows[0].attempts).toBe(webhookService.MAX_ATTEMPTS);
    expect(WebhookEvent.rows[0].processedAt).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/ALERT payment.captured evt_1 failed 10 times/));
    spy.mockRestore();
  });

  test('an event locked by another worker is not processed twice', async () => {
    WebhookEvent.reset([{ provider: 'razorpay', eventId: 'e', type: 'payment.captured', payload: {}, receivedAt: new Date(),
      lockedUntil: new Date(Date.now() + 60000) }]);
    expect(await webhookService.processEvent(WebhookEvent.rows[0]._id)).toBeNull();
    expect(await webhookService.processPending()).toEqual({ tried: 0, outcomes: {} });
  });

  test('processing a processed event is a no-op', async () => {
    await post(capturedEvent());
    await settle();
    expect(await webhookService.processEvent(WebhookEvent.rows[0]._id)).toBeNull();
    expect(Order.rows).toHaveLength(1);
  });

  test('after-order tasks failing does not fail the event', async () => {
    discountService.consumeDiscountCode.mockRejectedValueOnce(new Error('discount down'));
    await post(capturedEvent());
    await settle();
    expect(WebhookEvent.rows[0].outcome).toBe('order_created');
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/after-order task failed .*discount down/));
  });

  test('customer without an FCM token, order without a discount code', async () => {
    seed({ pending: { discountCode: null } });
    User.reset([{ _id: USER_ID }]);
    await post(capturedEvent());
    await settle();
    expect(Order.rows).toHaveLength(1);
    expect(discountService.consumeDiscountCode).not.toHaveBeenCalled();
    expect(notifications.sendOrderConfirmation).not.toHaveBeenCalled();
  });
});

describe('verifySignature', () => {
  const body = Buffer.from('{"event":"x"}');
  test.each([
    ['valid', sign(body), SECRET, true],
    ['uppercase hex is the same bytes', sign(body).toUpperCase(), SECRET, true],
    ['no secret', sign(body), '', false],
    ['non-string signature', 123, SECRET, false],
  ])('%s', (_n, sig, secret, ok) => {
    expect(webhookService.verifySignature(body, sig, secret)).toBe(ok);
  });
  test('body must be a Buffer', () => {
    expect(webhookService.verifySignature('{"event":"x"}', sign(body), SECRET)).toBe(false);
  });
});

describe('src/index.js wiring', () => {
  const src = require('fs').readFileSync(require.resolve('../src/index.js'), 'utf8');
  test('webhook route is mounted before /graphql (raw body before any JSON parser)', () => {
    const webhook = src.indexOf("app.use('/webhooks/razorpay'");
    const graphql = src.indexOf("'/graphql',\n") > -1 ? src.indexOf("'/graphql',\n") : src.indexOf("'/graphql',\r\n");
    expect(webhook).toBeGreaterThan(-1);
    expect(graphql).toBeGreaterThan(webhook);
    expect(src).not.toMatch(/^\s*app\.use\(express\.json\(\)\)/m);
  });
  test('the retry loop starts after MongoDB connects', () => {
    expect(src).toMatch(/_startSubscriptionExpirySweep\(\);\s*_startWebhookRetryLoop\(\);/);
  });
});
