'use strict';

/**
 * WP-05 — reconcile cron (src/jobs/reconcilePayments.js) and migration M04.
 */

const { reconcile, DEFAULTS } = require('../src/jobs/reconcilePayments');
const m04 = require('../src/scripts/migrations/004_pending_payment_captured');
const { createModel } = require('./helpers/memoryModel');

const NOW = new Date('2026-12-07T15:30:00Z');

function fakeRazorpay(pages) {
  return { payments: { all: jest.fn(async ({ skip }) => ({ items: pages[skip / DEFAULTS.pageSize] || [] })) } };
}

function fakeWebhookService(outcomeFor = () => 'order_exists') {
  return {
    processPending: jest.fn().mockResolvedValue({ tried: 2, outcomes: { order_created: 1, unhandled: 1 } }),
    applyCapturedPayment: jest.fn(async (args) => {
      const o = outcomeFor(args);
      if (o instanceof Error) throw o;
      return o;
    }),
  };
}

const pay = (id, orderId, extra = {}) => ({ id, order_id: orderId, status: 'captured', amount: 10000, ...extra });

describe('reconcile', () => {
  test('retries webhooks, then heals every captured scan-and-go payment; ignores others', async () => {
    const rzp = fakeRazorpay([[
      pay('pay_1', 'order_1'),
      pay('pay_2', 'order_2'),
      pay('pay_3', 'order_3', { status: 'failed' }),
      pay('pay_4', null),
      pay('pay_5', 'order_sub'),
      pay('pay_6', 'order_bad'),
      pay('pay_7', 'order_err'),
      pay('pay_8', 'order_8', { amount: 'x' }),
    ]]);
    const ws = fakeWebhookService(({ razorpayOrderId }) => ({
      order_1: 'order_created', order_sub: 'no_pending_payment', order_bad: 'amount_mismatch', order_err: new Error('boom'),
    }[razorpayOrderId] || 'order_exists'));
    const log = jest.fn();

    const s = await reconcile({ razorpay: rzp, webhookService: ws, now: NOW, log });

    expect(ws.processPending).toHaveBeenCalledWith({ limit: 500, now: NOW });
    expect(s.scanned).toBe(8);
    expect(s.captured).toBe(6);
    expect(s.outcomes).toEqual({ order_created: 1, order_exists: 2, no_pending_payment: 1, amount_mismatch: 1, error: 1 });
    expect(s.unmatched).toEqual(['order_sub/pay_5']);
    expect(s.alerts).toEqual(['amount mismatch order_bad/pay_6', 'error order_err/pay_7: boom']);
    expect(ws.applyCapturedPayment).toHaveBeenCalledWith({ razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', amountPaise: 10000, source: 'reconcile' });
    expect(ws.applyCapturedPayment).toHaveBeenCalledWith(expect.objectContaining({ razorpayOrderId: 'order_8', amountPaise: null }));
    expect(log).toHaveBeenCalledWith('error', '[reconcile] ALERT amount mismatch order_bad/pay_6');
    expect(log).toHaveBeenCalledWith('info', expect.stringMatching(/subscriptions or expired sessions\): order_sub\/pay_5/));
  });

  test('window: last 24 h, leaving the newest 15 min to the webhook and client', async () => {
    const rzp = fakeRazorpay([[]]);
    await reconcile({ razorpay: rzp, webhookService: fakeWebhookService(), now: NOW, log: jest.fn() });
    const nowSec = NOW.getTime() / 1000;
    expect(rzp.payments.all).toHaveBeenCalledWith({ from: nowSec - 24 * 3600, to: nowSec - 15 * 60, count: 100, skip: 0 });
  });

  test('pages through Razorpay until a short page', async () => {
    const full = Array.from({ length: 100 }, (_, i) => pay(`p${i}`, `o${i}`));
    const rzp = fakeRazorpay([full, full, [pay('last', 'olast')]]);
    const s = await reconcile({ razorpay: rzp, webhookService: fakeWebhookService(), now: NOW, log: jest.fn() });
    expect(rzp.payments.all).toHaveBeenCalledTimes(3);
    expect(s.captured).toBe(201);
  });

  test('stops at maxPages', async () => {
    const full = Array.from({ length: 100 }, (_, i) => pay(`p${i}`, `o${i}`));
    const rzp = { payments: { all: jest.fn().mockResolvedValue({ items: full }) } };
    await reconcile({ razorpay: rzp, webhookService: fakeWebhookService(), now: NOW, log: jest.fn(), maxPages: 2 });
    expect(rzp.payments.all).toHaveBeenCalledTimes(2);
  });

  test('a Razorpay API failure fails the job (cron exit 1)', async () => {
    const rzp = { payments: { all: jest.fn().mockRejectedValue(new Error('401 auth')) } };
    await expect(reconcile({ razorpay: rzp, webhookService: fakeWebhookService(), now: NOW, log: jest.fn() }))
      .rejects.toThrow('401 auth');
  });

  test('empty Razorpay response and default logger', async () => {
    const rzp = { payments: { all: jest.fn().mockResolvedValue(null) } };
    const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const s = await reconcile({ razorpay: rzp, webhookService: fakeWebhookService(), now: NOW });
    expect(s.scanned).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  test('default logger sends ALERT lines to console.error', async () => {
    const rzp = fakeRazorpay([[pay('pay_x', 'order_x')]]);
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const out = jest.spyOn(console, 'log').mockImplementation(() => {});
    await reconcile({ razorpay: rzp, webhookService: fakeWebhookService(() => 'amount_mismatch'), now: NOW });
    expect(err).toHaveBeenCalledWith('[reconcile] ALERT amount mismatch order_x/pay_x');
    err.mockRestore();
    out.mockRestore();
  });
});

describe('M04 004_pending_payment_captured', () => {
  const PendingPayment = createModel({ name: 'PendingPayment' });
  const exp = new Date('2026-12-07T16:00:00Z');

  beforeEach(() => PendingPayment.reset([
    { razorpayOrderId: 'a', status: 'pending', expiresAt: exp },                                // untouched
    { razorpayOrderId: 'b', status: 'pending', razorpayPaymentId: 'pay_b', expiresAt: exp },    // paid
    { razorpayOrderId: 'c', status: 'consumed', expiresAt: exp },                              // paid
    { razorpayOrderId: 'd', status: 'failed', expiresAt: exp },                                // audit
    { razorpayOrderId: 'e', status: 'consumed' },                                              // already fine
    { razorpayOrderId: 'f', status: 'pending', razorpayPaymentId: null, expiresAt: exp },      // untouched
  ]));

  test('dry run (default) counts and writes nothing', async () => {
    const log = jest.fn();
    expect(await m04.run({ apply: false, PendingPayment, log })).toEqual({ matched: 3, modified: 0 });
    expect(PendingPayment.updateMany).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toMatch(/DRY RUN: nothing written/);
  });

  test('--apply unsets expiresAt on paid/failed records only; second run is a no-op', async () => {
    const log = jest.fn();
    expect(await m04.run({ apply: true, PendingPayment, log })).toEqual({ matched: 3, modified: 3 });
    const withTtl = PendingPayment.rows.filter((r) => r.expiresAt).map((r) => r.razorpayOrderId);
    expect(withTtl).toEqual(['a', 'f']);
    expect(await m04.run({ apply: true, PendingPayment, log })).toEqual({ matched: 0, modified: 0 });
  });

  test('CLI is dry run unless --apply is given alone', () => {
    const src = require('fs').readFileSync(require.resolve('../src/scripts/migrations/004_pending_payment_captured.js'), 'utf8');
    expect(src).toMatch(/const apply = argv\.includes\('--apply'\) && !argv\.includes\('--dry-run'\)/);
  });
});

describe('PendingPayment schema (02 §1.6)', () => {
  const PendingPayment = jest.requireActual('../src/models/PendingPayment');
  test('status enum includes failed and captured; default pending with a TTL date', () => {
    expect(PendingPayment.schema.path('status').enumValues).toEqual(['pending', 'failed', 'captured', 'consumed']);
    const doc = new PendingPayment({ razorpayOrderId: 'o', userId: '64b000000000000000000001', storeId: '64b000000000000000000002', items: [], serverTotal: 1 });
    expect(doc.status).toBe('pending');
    expect(doc.expiresAt).toBeInstanceOf(Date);
  });
});

describe('WebhookEvent schema (02 §2.13)', () => {
  const WebhookEvent = jest.requireActual('../src/models/WebhookEvent');
  test('unique (provider, eventId), no TTL index', () => {
    const idx = WebhookEvent.schema.indexes();
    expect(idx).toContainEqual([{ provider: 1, eventId: 1 }, expect.objectContaining({ unique: true })]);
    expect(idx.some(([, opts]) => opts && opts.expireAfterSeconds !== undefined)).toBe(false);
  });
});
