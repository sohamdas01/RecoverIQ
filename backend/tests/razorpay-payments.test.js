/**
 * Features #2 and #23: Razorpay TEST-mode checkout, recovery checkout and the webhook success loop.
 *
 * Razorpay is never called: the HTTP transport is replaced with mocked order responses, keys are
 * fake `rzp_test_` values, and Kafka publishing is captured in memory. PostgreSQL is real.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { createApp } from '../app.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { config } from '../services/config/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision, getDecisionById } from '../db/queries/decisions.queries.js';
import { createRecoveryLink } from '../db/queries/recovery-links.queries.js';
import { AuthService } from '../services/auth/auth.service.js';
import { __setRazorpayTransportForTests } from '../services/payments/razorpay.client.js';
import { __setPublishersForTests, stableUuid } from '../services/payments/razorpay-payments.service.js';
import { getOutboxMessage, OUTBOX_KINDS, topicForKind } from '../kafka/outbox.js';
import { processOutcomeMessage } from '../kafka/consumers/outcome.consumer.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomBytes(4).toString('hex');
const KEY_ID = 'rzp_test_RecoverIQUnitTest';
const KEY_SECRET = `unit_key_secret_${uniq()}`;
const WEBHOOK_SECRET = `unit_webhook_secret_${uniq()}`;
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

describe('Features #2/#23: Razorpay test-mode checkout and webhook success loop', () => {
  let server;
  let http;
  const saved = {};
  const orderCalls = [];
  const outcomes = [];
  const failures = [];
  let outcomeShouldFail = false;
  const tenant = {};

  // ----- fixtures ------------------------------------------------------------------------------
  async function seedTenant(label) {
    const merchant = await createTestMerchant(`Rzp ${label}`);
    const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
    const viewer = await createTestUser({ merchantId: merchant.id, role: 'viewer' });
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Rzp customer ${label}`, email: `rzp.${label}.${uniq()}@example.com` });
    return { merchant, admin, viewer, customer };
  }

  /** A failed payment with a recovery case and a signed, single-use recovery link. */
  async function recoveryCase(t, { amount = 2999, expired = false } = {}) {
    const transaction = await createTransaction({
      merchantId: t.merchant.id, customerId: t.customer.id, amount, currency: 'INR',
      paymentMethod: 'card', status: 'failed', failureReason: 'card_expired', attemptCount: 1,
    });
    const decision = await createDecision({
      transactionId: transaction.id, recommendedAction: 'send_recovery_message', guardrailResult: 'ALLOW',
      status: 'executed', reasoning: 'Seeded recovery-link case', mlScore: 0.7, agentAnalystResponse: {}, finalAction: 'send_recovery_message',
    });
    const { token } = AuthService.generateRecoveryToken({ transactionId: transaction.id, amount, currency: 'INR', email: t.customer.email });
    const link = await createRecoveryLink({ transactionId: transaction.id, token, expiresAt: expired ? new Date(Date.now() - 60000) : new Date(Date.now() + 3600000) });
    return { transaction, decision, token, link };
  }

  const payment = (order, overrides = {}) => ({
    id: `pay_${uniq()}`, entity: 'payment', order_id: order.orderId, amount: order.amount, currency: order.currency,
    status: 'captured', method: 'upi', notes: {}, ...overrides,
  });
  const capturedEvent = (p) => ({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: p } } });
  const orderPaidEvent = (p, order) => ({
    entity: 'event', event: 'order.paid',
    payload: { payment: { entity: p }, order: { entity: { id: order.orderId, amount: order.amount, amount_paid: order.amount, currency: order.currency, status: 'paid' } } },
  });
  const failedEvent = (order, overrides = {}) => ({
    entity: 'event', event: 'payment.failed',
    payload: { payment: { entity: payment(order, { status: 'failed', method: 'upi', error_code: 'BAD_REQUEST_ERROR', error_reason: 'payment_failed', error_description: 'Payment failed at the bank', ...overrides }) } },
  });

  /** Deliver to the platform endpoint exactly as signed. */
  const deliver = (body, { eventId = `evt_${uniq()}`, secret = WEBHOOK_SECRET, path = '/api/webhooks/razorpay-checkout', signature } = {}) => {
    const raw = JSON.stringify(body);
    return http.post(path, raw, {
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Event-Id': eventId, 'X-Razorpay-Signature': signature ?? hmac(secret, raw) },
    });
  };

  const txRow = async (id) => (await pool.query('SELECT * FROM transactions WHERE id = $1', [id])).rows[0];
  const orderRow = async (razorpayOrderId) => (await pool.query('SELECT * FROM razorpay_orders WHERE razorpay_order_id = $1', [razorpayOrderId])).rows[0];
  const linkRow = async (id) => (await pool.query('SELECT * FROM recovery_links WHERE id = $1', [id])).rows[0];
  const newRecoveryOrder = async (token) => {
    const res = await http.post(`/api/recover/${token}/order`);
    assert.strictEqual(res.status, 200, JSON.stringify(res.data));
    return res.data.data;
  };

  before(async () => {
    saved.razorpay = { ...config.razorpay };
    config.razorpay.keyId = KEY_ID;
    config.razorpay.keySecret = KEY_SECRET;
    config.razorpay.webhookSecret = WEBHOOK_SECRET;

    __setRazorpayTransportForTests(async ({ method, path, data }) => {
      orderCalls.push({ method, path, data });
      await new Promise((r) => setTimeout(r, 20)); // a little latency, to make races real
      return { id: `order_${uniq()}`, entity: 'order', amount: data.amount, currency: data.currency, receipt: data.receipt, status: 'created', notes: data.notes };
    });
    __setPublishersForTests({
      outcome: async (p) => {
        if (outcomeShouldFail) throw new Error('KafkaJSConnectionError: broker unavailable');
        outcomes.push(p);
      },
      failure: async (p) => { failures.push(p); },
    });

    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
    tenant.A = await seedTenant('A');
    tenant.B = await seedTenant('B');
  });

  after(async () => {
    Object.assign(config.razorpay, saved.razorpay);
    __setRazorpayTransportForTests(null);
    __setPublishersForTests({});
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  // ----- Part A / B: order creation and the simulated purchase --------------------------------
  describe('Order creation', () => {
    it('refuses live keys and missing keys', async () => {
      const { token } = await recoveryCase(tenant.A);
      config.razorpay.keyId = ['rzp', 'live', 'ShouldNeverBeUsed'].join('_');
      const live = await http.post(`/api/recover/${token}/order`);
      config.razorpay.keyId = KEY_ID;
      assert.strictEqual(live.status, 503);
      assert.strictEqual(live.data.code, 'RAZORPAY_LIVE_KEYS_REFUSED');

      config.razorpay.keySecret = 'your_actual_razorpay_secret';
      const missing = await http.post(`/api/recover/${token}/order`);
      config.razorpay.keySecret = KEY_SECRET;
      assert.strictEqual(missing.status, 503);
      assert.strictEqual(missing.data.code, 'RAZORPAY_NOT_CONFIGURED');
    });

    it('simulated purchase: the server prices the product and ignores any amount from the browser', async () => {
      const before = orderCalls.length;
      const res = await http.post('/api/simulate/razorpay/order',
        { productId: 'pro_monthly', customerName: 'Sim Buyer', customerEmail: `sim.${uniq()}@example.com`, amount: 1, currency: 'USD' },
        { headers: bearer(tenant.A.admin.token) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      const order = res.data.data;
      assert.strictEqual(order.amount, 299900);
      assert.strictEqual(order.currency, 'INR');
      assert.strictEqual(order.keyId, KEY_ID);
      assert.ok(!JSON.stringify(res.data).includes(KEY_SECRET), 'the key secret never reaches the browser');
      assert.strictEqual(orderCalls.length, before + 1);
      assert.strictEqual(orderCalls.at(-1).data.amount, 299900);
      assert.strictEqual(orderCalls.at(-1).data.notes.recoveriq_transaction_id, order.transactionId);

      const row = await orderRow(order.orderId);
      assert.strictEqual(row.transaction_id, order.transactionId);
      assert.strictEqual(row.merchant_id, tenant.A.merchant.id);
      assert.strictEqual(row.purpose, 'simulated_purchase');
      assert.strictEqual((await txRow(order.transactionId)).status, 'pending');
    });

    it('simulated purchase: unknown products and non-admins are refused', async () => {
      const bad = await http.post('/api/simulate/razorpay/order', { productId: 'free_money', customerEmail: 'x@example.com' }, { headers: bearer(tenant.A.admin.token) });
      assert.strictEqual(bad.status, 400);
      const viewer = await http.post('/api/simulate/razorpay/order', { productId: 'pro_monthly', customerEmail: 'x@example.com' }, { headers: bearer(tenant.A.viewer.token) });
      assert.strictEqual(viewer.status, 403);
    });

    it('recovery order: amount comes from the transaction, and concurrent checkouts share one order', async () => {
      const { token, transaction, link } = await recoveryCase(tenant.A, { amount: 1234.5 });
      const before = orderCalls.length;
      const results = await Promise.all(Array.from({ length: 6 }, () => http.post(`/api/recover/${token}/order`, { amount: 1 })));
      assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.data)));
      const ids = new Set(results.map((r) => r.data.data.orderId));
      assert.strictEqual(ids.size, 1, 'one open order per recovery link');
      assert.strictEqual(orderCalls.length, before + 1, 'Razorpay called once');
      assert.strictEqual(results[0].data.data.amount, 123450);
      const open = (await pool.query("SELECT COUNT(*)::int AS n FROM razorpay_orders WHERE recovery_link_id = $1 AND status = 'created'", [link.id])).rows[0].n;
      assert.strictEqual(open, 1);
      assert.strictEqual((await orderRow([...ids][0])).transaction_id, transaction.id);
    });

    it('rejects invalid, expired and already-used recovery links', async () => {
      assert.strictEqual((await http.post('/api/recover/not-a-real-token/order')).status, 401);
      const expired = await recoveryCase(tenant.A, { expired: true });
      const exp = await http.post(`/api/recover/${expired.token}/order`);
      assert.strictEqual(exp.status, 410);
      assert.strictEqual(exp.data.code, 'LINK_EXPIRED');
      const used = await recoveryCase(tenant.A);
      await pool.query('UPDATE recovery_links SET used_at = now() WHERE id = $1', [used.link.id]);
      const reused = await http.post(`/api/recover/${used.token}/order`);
      assert.strictEqual(reused.status, 410);
      assert.strictEqual(reused.data.code, 'LINK_USED');
    });

    it('the retired fake /pay endpoint changes nothing', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const res = await http.post(`/api/recover/${token}/pay`, { paymentMethod: 'card' });
      assert.strictEqual(res.status, 410);
      assert.strictEqual((await txRow(transaction.id)).status, 'failed');
    });
  });

  // ----- Part C: the browser callback is never enough --------------------------------------------
  describe('Checkout callback verification', () => {
    it('a verified Checkout success alone does not recover the payment', async () => {
      const { token, transaction, link } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const paymentId = `pay_${uniq()}`;

      const forged = await http.post(`/api/recover/${token}/verify`, { razorpay_order_id: order.orderId, razorpay_payment_id: paymentId, razorpay_signature: 'deadbeef' });
      assert.strictEqual(forged.status, 400);
      assert.strictEqual(forged.data.code, 'INVALID_SIGNATURE');

      const good = await http.post(`/api/recover/${token}/verify`, {
        razorpay_order_id: order.orderId, razorpay_payment_id: paymentId, razorpay_signature: hmac(KEY_SECRET, `${order.orderId}|${paymentId}`),
      });
      assert.strictEqual(good.status, 200);
      assert.strictEqual(good.data.data.status, 'confirming');
      assert.strictEqual((await txRow(transaction.id)).status, 'failed', 'not recovered without a verified webhook');
      assert.strictEqual((await linkRow(link.id)).used_at, null, 'link stays usable');
      assert.strictEqual((await http.get(`/api/recover/${token}/payment-status`)).data.data.status, 'confirming');
    });

    it('a Checkout response for another link\'s order is rejected', async () => {
      const a = await recoveryCase(tenant.A);
      const b = await recoveryCase(tenant.A);
      const orderB = await newRecoveryOrder(b.token);
      const paymentId = `pay_${uniq()}`;
      const res = await http.post(`/api/recover/${a.token}/verify`, {
        razorpay_order_id: orderB.orderId, razorpay_payment_id: paymentId, razorpay_signature: hmac(KEY_SECRET, `${orderB.orderId}|${paymentId}`),
      });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.data.code, 'ORDER_MISMATCH');
    });
  });

  // ----- Part D: webhooks ------------------------------------------------------------------------
  describe('Webhook success loop', () => {
    it('rejects bad signatures and a missing webhook secret, and applies nothing', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const body = capturedEvent(payment(order));
      assert.strictEqual((await deliver(body, { signature: 'not-a-signature' })).status, 401);
      assert.strictEqual((await deliver(body, { secret: 'some-other-secret' })).status, 401);
      config.razorpay.webhookSecret = 'rzp_webhook_secret_placeholder';
      const unset = await deliver(body);
      config.razorpay.webhookSecret = WEBHOOK_SECRET;
      assert.strictEqual(unset.status, 401);
      assert.strictEqual((await txRow(transaction.id)).status, 'failed');
      // The old unscoped path still does not exist.
      assert.strictEqual((await deliver(body, { path: '/api/webhooks/razorpay' })).status, 404);
    });

    it('a verified payment.captured recovers once; duplicates and out-of-order events change nothing', async () => {
      const { token, transaction, decision, link } = await recoveryCase(tenant.A, { amount: 4999 });
      const order = await newRecoveryOrder(token);
      const p = payment(order, { notes: { recoveriq_transaction_id: transaction.id } });
      const eventId = `evt_${uniq()}`;
      const before = outcomes.length;

      const first = await deliver(capturedEvent(p), { eventId });
      assert.strictEqual(first.status, 200, JSON.stringify(first.data));
      assert.strictEqual(first.data.result.status, 'recovered');

      const tx = await txRow(transaction.id);
      assert.strictEqual(tx.status, 'recovered');
      assert.strictEqual(tx.metadata.recoveredAmount, 4999);
      const o = await orderRow(order.orderId);
      assert.strictEqual(o.status, 'paid');
      assert.strictEqual(o.razorpay_payment_id, p.id);
      assert.ok(o.paid_at);
      assert.strictEqual(o.outcome_published, true);
      assert.ok((await linkRow(link.id)).used_at, 'link is single-use');

      // Exactly one outcome, for this case.
      assert.strictEqual(outcomes.length, before + 1);
      const outcome = outcomes.at(-1);
      assert.strictEqual(outcome.caseId, decision.id);
      assert.strictEqual(outcome.outcome, 'recovered');
      assert.strictEqual(outcome.recoveredAmount, 4999);

      // Same delivery again, a second event for the same payment, order.paid, and a late failure.
      const dup = await deliver(capturedEvent(p), { eventId });
      assert.strictEqual(dup.data.result.status, 'duplicate');
      assert.strictEqual((await deliver(capturedEvent(p))).data.result.status, 'already_applied');
      assert.strictEqual((await deliver(orderPaidEvent(p, order))).data.result.status, 'already_applied');
      assert.strictEqual((await deliver(failedEvent(order))).data.result.status, 'ignored_already_paid');
      assert.strictEqual(outcomes.length, before + 1, 'never published twice');
      assert.strictEqual((await txRow(transaction.id)).metadata.recoveredAmount, 4999);

      // The page now reports paid, and the link cannot start another payment.
      assert.strictEqual((await http.get(`/api/recover/${token}/payment-status`)).data.data.status, 'paid');
      assert.strictEqual((await http.post(`/api/recover/${token}/order`)).status, 409);
    });

    it('order.paid (without payment.captured first) also recovers', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const res = await deliver(orderPaidEvent(payment(order), order));
      assert.strictEqual(res.data.result.status, 'recovered');
      assert.strictEqual((await txRow(transaction.id)).status, 'recovered');
    });

    it('wrong amount or currency never recovers', async () => {
      const a = await recoveryCase(tenant.A);
      const orderA = await newRecoveryOrder(a.token);
      const wrongAmount = await deliver(capturedEvent(payment(orderA, { amount: orderA.amount - 100 })));
      assert.strictEqual(wrongAmount.data.result.status, 'amount_mismatch');
      assert.strictEqual((await orderRow(orderA.orderId)).status, 'mismatch');
      assert.strictEqual((await txRow(a.transaction.id)).status, 'failed');

      const b = await recoveryCase(tenant.A);
      const orderB = await newRecoveryOrder(b.token);
      const wrongCurrency = await deliver(capturedEvent(payment(orderB, { currency: 'USD' })));
      assert.strictEqual(wrongCurrency.data.result.status, 'amount_mismatch');
      assert.strictEqual((await txRow(b.transaction.id)).status, 'failed');
    });

    it('a payment naming another transaction, or an unknown order, never recovers', async () => {
      const a = await recoveryCase(tenant.A);
      const other = await recoveryCase(tenant.A);
      const orderA = await newRecoveryOrder(a.token);
      const res = await deliver(capturedEvent(payment(orderA, { notes: { recoveriq_transaction_id: other.transaction.id } })));
      assert.strictEqual(res.data.result.status, 'mapping_mismatch');
      assert.strictEqual((await txRow(a.transaction.id)).status, 'failed');
      assert.strictEqual((await txRow(other.transaction.id)).status, 'failed');

      const unknown = await deliver(capturedEvent(payment({ orderId: `order_${uniq()}`, amount: 299900, currency: 'INR' })));
      assert.strictEqual(unknown.data.result.status, 'unknown_order');
    });

    it('a second payment after the transaction is already recovered is flagged, never credited twice', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const order1 = await newRecoveryOrder(token);
      // A second order for the same payment (e.g. opened before the first one was paid).
      const order2 = { orderId: `order_${uniq()}`, amount: order1.amount, currency: order1.currency };
      await pool.query(
        "INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, purpose, amount, currency) VALUES ($1, $2, $3, $4, 'recovery', $5, $6)",
        [crypto.randomUUID(), order2.orderId, tenant.A.merchant.id, transaction.id, order2.amount, order2.currency]
      );
      const before = outcomes.length;
      assert.strictEqual((await deliver(capturedEvent(payment(order1)))).data.result.status, 'recovered');
      const second = await deliver(capturedEvent(payment(order2)));
      assert.strictEqual(second.data.result.status, 'duplicate_payment_needs_refund');
      assert.strictEqual((await orderRow(order2.orderId)).status, 'paid_duplicate');
      assert.strictEqual(outcomes.length, before + 1);
    });

    it('a failed recovery attempt is recorded without opening a new case', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const before = failures.length;
      const res = await deliver(failedEvent(order));
      assert.strictEqual(res.data.result.status, 'recovery_attempt_failed');
      assert.strictEqual(failures.length, before, 'no new payment.failed ingestion');
      assert.strictEqual((await txRow(transaction.id)).status, 'failed');
      const msgs = (await pool.query("SELECT event_taken FROM messages WHERE transaction_id = $1 AND event_taken = 'recovery_payment_failed'", [transaction.id])).rows;
      assert.strictEqual(msgs.length, 1);
    });
  });

  describe('Simulated purchase failure -> payment.failed ingestion', () => {
    it('the first failure turns the purchase into a failed payment and queues it once', async () => {
      const res = await http.post('/api/simulate/razorpay/order', { productId: 'starter_monthly', customerName: 'Sim', customerEmail: `simfail.${uniq()}@example.com` }, { headers: bearer(tenant.A.admin.token) });
      const order = res.data.data;
      const before = failures.length;
      const eventId = `evt_${uniq()}`;
      const body = failedEvent(order, { error_reason: 'payment_failed_insufficient_funds', method: 'card' });

      const first = await deliver(body, { eventId });
      assert.strictEqual(first.data.result.status, 'failure_ingested');
      const tx = await txRow(order.transactionId);
      assert.strictEqual(tx.status, 'failed');
      assert.strictEqual(tx.failure_reason, 'insufficient_funds');
      assert.strictEqual(failures.length, before + 1);
      assert.strictEqual(failures.at(-1).transaction.id, order.transactionId);

      assert.strictEqual((await deliver(body, { eventId })).data.result.status, 'duplicate');
      assert.strictEqual((await deliver(failedEvent(order))).data.result.status, 'failure_recorded');
      assert.strictEqual(failures.length, before + 1, 'queued exactly once');

      // The customer then pays successfully in the same checkout: that payment recovers it.
      const paid = await deliver(capturedEvent(payment(order)));
      assert.strictEqual(paid.data.result.status, 'recovered_no_case');
      assert.strictEqual((await txRow(order.transactionId)).status, 'recovered');
    });

    it('a purchase paid on the first try is not a recovery', async () => {
      const res = await http.post('/api/simulate/razorpay/order', { productId: 'starter_monthly', customerName: 'Sim', customerEmail: `simok.${uniq()}@example.com` }, { headers: bearer(tenant.A.admin.token) });
      const order = res.data.data;
      const paid = await deliver(capturedEvent(payment(order)));
      assert.strictEqual(paid.data.result.status, 'paid_first_attempt');
      assert.strictEqual((await txRow(order.transactionId)).status, 'pending');
    });
  });

  describe('Kafka outcome publishing and reconciliation', () => {
    it('if Kafka is down the recovery is kept, Razorpay is asked to retry, and the retry re-publishes', async () => {
      const { token, transaction, decision } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const p = payment(order);
      const eventId = `evt_${uniq()}`;
      const before = outcomes.length;

      outcomeShouldFail = true;
      const down = await deliver(capturedEvent(p), { eventId });
      outcomeShouldFail = false;
      assert.strictEqual(down.status, 503);
      assert.strictEqual((await txRow(transaction.id)).status, 'recovered', 'state change is saved');
      assert.strictEqual((await orderRow(order.orderId)).outcome_published, false);
      // The outcome was written to the outbox in the same transaction: even without Razorpay's
      // redelivery (or after a crash right after commit) the outbox relay would publish it.
      const outboxRow = await getOutboxMessage(topicForKind(OUTBOX_KINDS.OUTCOME_EVENT), stableUuid(`razorpay-recovered:${p.id}`));
      assert.ok(outboxRow, 'outcome kept in the outbox');
      assert.strictEqual(outboxRow.status, 'pending');
      assert.strictEqual(outboxRow.payload.caseId, decision.id);

      const redelivery = await deliver(capturedEvent(p), { eventId });
      assert.strictEqual(redelivery.status, 200);
      assert.strictEqual(redelivery.data.result.status, 'republished');
      assert.strictEqual(outcomes.length, before + 1);
      assert.strictEqual(outcomes.at(-1).caseId, decision.id);
      assert.strictEqual((await orderRow(order.orderId)).outcome_published, true);
      assert.strictEqual((await getOutboxMessage(topicForKind(OUTBOX_KINDS.OUTCOME_EVENT), stableUuid(`razorpay-recovered:${p.id}`))).status, 'published');
    });

    it('the outcome reconciles through the existing consumer: case executed, payment recovered once', async () => {
      const { token, transaction, decision } = await recoveryCase(tenant.A, { amount: 777 });
      const order = await newRecoveryOrder(token);
      await deliver(capturedEvent(payment(order)));
      const outcome = outcomes.at(-1);
      assert.strictEqual(outcome.caseId, decision.id);

      const msg = { value: Buffer.from(JSON.stringify(outcome)), offset: '0' };
      const first = await processOutcomeMessage({ topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: msg, consumer: null });
      assert.strictEqual(first.success, true);
      assert.strictEqual((await getDecisionById(decision.id)).decision.status, 'executed');
      const tx = await txRow(transaction.id);
      assert.strictEqual(tx.status, 'recovered');
      assert.strictEqual(Number(tx.metadata.recoveredAmount), 777);

      await processOutcomeMessage({ topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: msg, consumer: null });
      assert.strictEqual(Number((await txRow(transaction.id)).metadata.recoveredAmount), 777, 'replayed outcome changes nothing');
    });
  });

  describe('Tenant isolation', () => {
    it('another merchant\'s endpoint cannot settle this merchant\'s order', async () => {
      const { token, transaction } = await recoveryCase(tenant.A);
      const order = await newRecoveryOrder(token);
      const body = capturedEvent(payment(order));
      const viaB = await deliver(body, { path: `/api/webhooks/razorpay/${tenant.B.merchant.id}`, secret: tenant.B.merchant.webhookSecret });
      assert.strictEqual(viaB.status, 200);
      assert.strictEqual(viaB.data.result.status, 'ignored_merchant_mismatch');
      assert.strictEqual((await txRow(transaction.id)).status, 'failed');

      // The owning merchant's own endpoint (its own secret) does apply it.
      const viaA = await deliver(body, { path: `/api/webhooks/razorpay/${tenant.A.merchant.id}`, secret: tenant.A.merchant.webhookSecret });
      assert.strictEqual(viaA.data.result.status, 'recovered');
      assert.strictEqual((await txRow(transaction.id)).status, 'recovered');
    });

    it('a merchant\'s simulated orders belong to that merchant only', async () => {
      const res = await http.post('/api/simulate/razorpay/order', { productId: 'starter_monthly', customerName: 'B buyer', customerEmail: `b.${uniq()}@example.com` }, { headers: bearer(tenant.B.admin.token) });
      const row = await orderRow(res.data.data.orderId);
      assert.strictEqual(row.merchant_id, tenant.B.merchant.id);
      assert.strictEqual((await txRow(row.transaction_id)).merchant_id, tenant.B.merchant.id);
    });
  });
});
