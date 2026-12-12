'use strict';

/**
 * WP-06 wiring: orderService issues the scan-and-go invoice after the order is
 * written (client callback and webhook), heals an order whose invoice was
 * missed, and never fails a paid order because of the invoice.
 */

jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/PendingPayment', () => require('./helpers/memoryModel').createModel({
  name: 'PendingPayment', unique: [(d) => d.razorpayOrderId],
}));
jest.mock('../src/models/Order', () => require('./helpers/memoryModel').createModel({
  name: 'Order', unique: [(d) => d.razorpayOrderId ?? null],
}));
jest.mock('../src/models/Product', () => require('./helpers/memoryModel').createModel({ name: 'Product' }));
jest.mock('../src/models/User', () => ({}));
jest.mock('../src/models/Store', () => ({ findById: jest.fn().mockResolvedValue({ name: 'S', storeCode: 'S01' }) }));
jest.mock('../src/models/CartCheckEvent', () => ({ findOneAndUpdate: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/services/notificationService', () => ({ sendNewOrderToStaff: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/invoiceService', () => ({ ensureInvoiceForOrder: jest.fn(), INVOICE_RETRY_MS: { customer: 8000, background: 60000 } }));

const PendingPayment = require('../src/models/PendingPayment');
const Order = require('../src/models/Order');
const { ensureInvoiceForOrder } = require('../src/services/invoiceService');
const orderService = require('../src/services/orderService');

const QUOTE = { version: '1.0.0', docType: 'INV', totals: { grandTotalPaise: 99900 } };

function seedPending(over = {}) {
  PendingPayment.reset([{
    razorpayOrderId: 'rzp_1', userId: 'u1', storeId: 's1', status: 'pending',
    items: [{ barcode: 'A', name: 'Shirt', price: 999, quantity: 1 }],
    subtotal: 999, discountAmount: 0, total: 951.43, tax: 47.57, serverTotal: 999, amountPaise: 99900, taxQuote: QUOTE,
    ...over,
  }]);
}

beforeEach(() => {
  jest.clearAllMocks();
  Order.reset();
  ensureInvoiceForOrder.mockImplementation(async (orderId) => ({ _id: `inv-${orderId}`, number: 'WI/2627/000001' }));
});

test('client callback: the new order gets its invoice number in the response', async () => {
  seedPending();
  const order = await orderService.createOrder({ userId: 'u1', razorpayOrderId: 'rzp_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'ok' });
  // the customer is waiting: short retry budget
  expect(ensureInvoiceForOrder).toHaveBeenCalledWith(order._id, { maxMs: 8000 });
  expect(order).toEqual(expect.objectContaining({ invoiceNumber: 'WI/2627/000001', invoiceId: `inv-${order._id}` }));
});

test('an invoice failure never fails the paid order', async () => {
  seedPending();
  ensureInvoiceForOrder.mockResolvedValue(null);
  const order = await orderService.createOrder({ userId: 'u1', razorpayOrderId: 'rzp_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'ok' });
  expect(order._id).toBeTruthy();
  expect(order.invoiceNumber).toBeUndefined();
});

test('an order priced before WP-04 (no taxQuote) is not sent for an invoice', async () => {
  seedPending({ taxQuote: undefined });
  await orderService.createOrder({ userId: 'u1', razorpayOrderId: 'rzp_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'ok' });
  expect(ensureInvoiceForOrder).not.toHaveBeenCalled();
});

test('webhook on an existing order without an invoice heals it; with one, does nothing', async () => {
  Order.reset([{ _id: 'o9', razorpayOrderId: 'rzp_9', user: 'u1', storeId: 's1', taxQuote: QUOTE, invoiceId: null }]);
  const r = await orderService.createOrderFromCapturedPayment({ razorpayOrderId: 'rzp_9', razorpayPaymentId: 'pay_9' });
  expect(r.outcome).toBe('order_exists');
  expect(ensureInvoiceForOrder).toHaveBeenCalledWith('o9', { maxMs: 60000 });

  ensureInvoiceForOrder.mockClear();
  Order.reset([{ _id: 'o8', razorpayOrderId: 'rzp_8', user: 'u1', storeId: 's1', taxQuote: QUOTE, invoiceId: 'inv-x' }]);
  await orderService.createOrderFromCapturedPayment({ razorpayOrderId: 'rzp_8', razorpayPaymentId: 'pay_8' });
  expect(ensureInvoiceForOrder).not.toHaveBeenCalled();
});

test('webhook creating the order issues the invoice too', async () => {
  seedPending();
  const r = await orderService.createOrderFromCapturedPayment({ razorpayOrderId: 'rzp_1', razorpayPaymentId: 'pay_1', amountPaise: 99900 });
  expect(r.outcome).toBe('order_created');
  // nobody waits on the webhook: long retry budget
  expect(ensureInvoiceForOrder).toHaveBeenCalledWith(r.order._id, { maxMs: 60000 });
});

test('client retry on an existing order without an invoice uses the customer budget', async () => {
  seedPending({ status: 'consumed' });
  Order.reset([{ _id: 'o7', razorpayOrderId: 'rzp_1', user: 'u1', storeId: 's1', taxQuote: QUOTE, invoiceId: null }]);
  await orderService.createOrder({ userId: 'u1', razorpayOrderId: 'rzp_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'ok' });
  expect(ensureInvoiceForOrder).toHaveBeenCalledWith('o7', { maxMs: 8000 });
});
