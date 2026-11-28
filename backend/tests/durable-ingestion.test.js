/**
 * Durable API / webhook ingestion idempotency + transactional outbox (migration 0007).
 *
 * Under test: an incoming payment event is identified by (merchant, source, external id) in PostgreSQL
 * (ingestion_events, unique index), so repeats (sequential, concurrent, after Redis forgets) never create
 * a second payment record or Kafka message; the record and its Kafka message are written in ONE
 * transaction (event_outbox), so neither a Kafka outage nor a crash between commit and publish can lose
 * an accepted event; the outbox relay publishes what is pending, with retries.
 *
 * Isolation: throwaway test merchants; Kafka publishing goes through the outbox test seam (an in-memory
 * recorder or a failing publisher), so no real topic is written; relays are scoped to this file's
 * merchants. Webhooks are signed with each test merchant's own secret. No real payment, no Razorpay call.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { createApp } from '../app.js';
import { pool, closeDatabasePool } from '../db/index.js';
import {
  EventProducerService,
  __setIngestionHooksForTests,
  ingestionEventId,
} from '../services/ingestion/event-producer.service.js';
import { __setOutboxPublishersForTests, getOutboxMessage, OUTBOX_KINDS, topicForKind } from '../kafka/outbox.js';
import { OutboxRelayWorker } from '../kafka/outbox-relay.worker.js';
import { config } from '../services/config/index.js';
import { disconnectRedis, forgetIdempotencyMarker } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomBytes(4).toString('hex');
const never = () => new Promise(() => {});
const PAYMENT_TOPIC = () => topicForKind(OUTBOX_KINDS.PAYMENT_EVENT);
const sign = (raw, secret) => crypto.createHmac('sha256', secret).update(raw).digest('hex');

const published = [];
const recordingPublisher = { payment_event: async (p) => { published.push(p); return { topic: PAYMENT_TOPIC(), partition: 0, offset: String(published.length) }; } };
const brokerDown = { payment_event: async () => { const e = new Error('Kafka broker unavailable (test)'); e.code = 'ECONNREFUSED'; throw e; } };

const event = (merchantId, extra = {}) => ({
  merchantId,
  customer: { name: 'Durable Ingest', email: `durable.${uniq()}@example.com` },
  amount: 1299,
  currency: 'INR',
  paymentMethod: 'upi',
  failureReason: 'bank_outage',
  attemptCount: 1,
  metadata: { test: 'durable-ingestion' },
  ...extra,
});

const ledgerRow = async (merchantId, source, externalId) => (await pool.query(
  'SELECT * FROM ingestion_events WHERE merchant_id = $1 AND source = $2 AND external_id = $3', [merchantId, source, externalId])).rows[0];
const txCount = async (merchantId, email) => Number((await pool.query(
  `SELECT count(*) FROM transactions t JOIN customers c ON c.id = t.customer_id WHERE t.merchant_id = $1 AND c.email = $2`, [merchantId, email])).rows[0].count);
const outboxFor = async (eventId) => (await pool.query('SELECT * FROM event_outbox WHERE event_id = $1', [eventId])).rows;
const publishesOf = (eventId) => published.filter((p) => p.eventId === eventId).length;
const relayFor = (merchantId, workerId) => new OutboxRelayWorker({ workerId, settings: { merchantId, backoffBaseSeconds: 60 } });
const makeDue = (eventId) => pool.query("UPDATE event_outbox SET next_attempt_at = now() WHERE event_id = $1 AND status = 'pending'", [eventId]);

describe('Durable ingestion idempotency and transactional outbox', () => {
  let server;
  let http;
  let A;
  let B;
  let adminA;
  let originalGrace;

  before(async () => {
    originalGrace = config.outbox.inlineGraceSeconds;
    __setOutboxPublishersForTests(recordingPublisher);
    A = await createTestMerchant('Ingest A');
    B = await createTestMerchant('Ingest B');
    adminA = await createTestUser({ merchantId: A.id, role: 'admin' });
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
  });

  after(async () => {
    config.outbox.inlineGraceSeconds = originalGrace;
    __setOutboxPublishersForTests(null);
    __setIngestionHooksForTests(null);
    await new Promise((resolve) => server.close(resolve));
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('the same API event submitted repeatedly creates one payment, one outbox message and one publish', async () => {
    const key = `idem_${uniq()}`;
    const input = event(A.id, { idempotencyKey: key });
    const first = await EventProducerService.ingestAndPublishPaymentFailure(input);
    assert.strictEqual(first.status, 'queued');
    assert.strictEqual(first.eventId, ingestionEventId(A.id, 'api', key));
    const viaCache = await EventProducerService.ingestAndPublishPaymentFailure(input);
    assert.strictEqual(viaCache.status, 'duplicate');
    assert.strictEqual(viaCache.dedupedBy, 'redis', 'fast path');
    for (let i = 0; i < 3; i += 1) {
      await forgetIdempotencyMarker(`idempotency:ingest:${A.id}:api:${key}`);
      const again = await EventProducerService.ingestAndPublishPaymentFailure(input);
      assert.strictEqual(again.status, 'duplicate');
      assert.strictEqual(again.dedupedBy, 'database');
      assert.strictEqual(again.transactionId, first.transactionId);
      assert.strictEqual(again.eventId, first.eventId);
    }
    assert.strictEqual(await txCount(A.id, input.customer.email), 1);
    assert.strictEqual((await outboxFor(first.eventId)).length, 1);
    assert.strictEqual((await outboxFor(first.eventId))[0].status, 'published');
    assert.strictEqual(publishesOf(first.eventId), 1);
    const row = await ledgerRow(A.id, 'api', key);
    assert.strictEqual(row.status, 'accepted');
    assert.strictEqual(row.transaction_id, first.transactionId);
    assert.strictEqual(row.duplicate_count, 3);
    assert.strictEqual(row.request_payload.customer.email, input.customer.email, 'original payload preserved');
  });

  it('Redis TTL expiry: with the cache gone, PostgreSQL still deduplicates', async () => {
    const key = `ttl_${uniq()}`;
    const input = event(A.id, { idempotencyKey: key });
    const first = await EventProducerService.ingestAndPublishPaymentFailure(input);
    const cached = await EventProducerService.ingestAndPublishPaymentFailure(input);
    assert.strictEqual(cached.dedupedBy, 'redis');
    await forgetIdempotencyMarker(`idempotency:ingest:${A.id}:api:${key}`); // what a TTL expiry does
    const afterExpiry = await EventProducerService.ingestAndPublishPaymentFailure(input);
    assert.strictEqual(afterExpiry.status, 'duplicate');
    assert.strictEqual(afterExpiry.dedupedBy, 'database');
    assert.strictEqual(afterExpiry.transactionId, first.transactionId);
    assert.strictEqual(await txCount(A.id, input.customer.email), 1);
    assert.strictEqual(publishesOf(first.eventId), 1);
  });

  it('concurrent HTTP requests with the same Idempotency-Key: exactly one is accepted', async () => {
    const key = `conc_${uniq()}`;
    const email = `conc.${uniq()}@example.com`;
    const body = { customerEmail: email, customerName: 'Concurrent', amount: 1500, paymentMethod: 'card', failureReason: 'card_expired' };
    const responses = await Promise.all(Array.from({ length: 6 }, () => http.post('/api/simulate/purchase', body, {
      headers: { ...bearer(adminA.token), 'Idempotency-Key': key },
    })));
    for (const r of responses) assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const statuses = responses.map((r) => r.data.data.status);
    assert.strictEqual(statuses.filter((s) => s === 'queued').length, 1, statuses.join(','));
    assert.strictEqual(statuses.filter((s) => s === 'duplicate').length, 5);
    assert.strictEqual(new Set(responses.map((r) => r.data.data.transactionId)).size, 1);
    assert.strictEqual(await txCount(A.id, email), 1);
    const eventId = ingestionEventId(A.id, 'api', key);
    assert.strictEqual((await outboxFor(eventId)).length, 1);
    assert.strictEqual(publishesOf(eventId), 1);

    // The same key for a different request is refused, not silently treated as the old one.
    const reused = await http.post('/api/simulate/purchase', { ...body, amount: 9999 }, { headers: { ...bearer(adminA.token), 'Idempotency-Key': key } });
    assert.strictEqual(reused.status, 409);
    assert.strictEqual(reused.data.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.strictEqual(await txCount(A.id, email), 1);
  });

  it('Kafka publish failure after persistence: accepted (202), kept in the outbox, published by the relay', async () => {
    const key = `down_${uniq()}`;
    const email = `down.${uniq()}@example.com`;
    __setOutboxPublishersForTests(brokerDown);
    const res = await http.post('/api/simulate/purchase', { customerEmail: email, amount: 2100 }, {
      headers: { ...bearer(adminA.token), 'Idempotency-Key': key },
    });
    __setOutboxPublishersForTests(recordingPublisher);
    assert.strictEqual(res.status, 202, JSON.stringify(res.data));
    assert.strictEqual(res.data.data.status, 'accepted');
    assert.strictEqual(res.data.data.publishPending, true);
    assert.ok(res.data.data.transactionId, 'the payment is stored');

    const eventId = ingestionEventId(A.id, 'api', key);
    const [pending] = await outboxFor(eventId);
    assert.strictEqual(pending.status, 'pending');
    assert.match(pending.last_error, /unavailable/);
    assert.strictEqual(publishesOf(eventId), 0);

    // A client retry is a duplicate (no second payment), and the event is still not lost.
    const retry = await http.post('/api/simulate/purchase', { customerEmail: email, amount: 2100 }, {
      headers: { ...bearer(adminA.token), 'Idempotency-Key': key },
    });
    assert.strictEqual(retry.data.data.status, 'duplicate');

    const pass = await relayFor(A.id).runOnce();
    assert.ok(pass.results.some((r) => r.eventId === eventId && r.published));
    assert.strictEqual((await getOutboxMessage(PAYMENT_TOPIC(), eventId)).status, 'published');
    assert.strictEqual(publishesOf(eventId), 1);
    assert.strictEqual(published.find((p) => p.eventId === eventId).transactionId, res.data.data.transactionId);
    assert.strictEqual(await txCount(A.id, email), 1);
  });

  it('process crash between persistence and publishing: the relay publishes the accepted event', async () => {
    const key = `crash_${uniq()}`;
    const input = event(A.id, { idempotencyKey: key });
    const reached = { resolve: null };
    const committed = new Promise((r) => { reached.resolve = r; });
    __setIngestionHooksForTests({ afterCommit: async () => { reached.resolve(); await never(); } });
    EventProducerService.ingestAndPublishPaymentFailure(input); // never returns: the process "died" after commit
    await committed;
    __setIngestionHooksForTests(null);

    const eventId = ingestionEventId(A.id, 'api', key);
    assert.strictEqual((await outboxFor(eventId))[0].status, 'pending');
    assert.strictEqual(publishesOf(eventId), 0);

    // The relay leaves it alone during the inline-publish grace period...
    assert.ok(!(await relayFor(A.id).runOnce()).results.some((r) => r.eventId === eventId));
    // ...and publishes it once that has passed.
    await makeDue(eventId);
    await relayFor(A.id).runOnce();
    assert.strictEqual((await outboxFor(eventId))[0].status, 'published');
    assert.strictEqual(publishesOf(eventId), 1);
    const dup = await EventProducerService.ingestAndPublishPaymentFailure(input);
    assert.strictEqual(dup.status, 'duplicate');
    assert.strictEqual(await txCount(A.id, input.customer.email), 1);
  });

  it('outbox relay: retries with backoff while Kafka is down; concurrent relays publish each message once', async () => {
    __setOutboxPublishersForTests(brokerDown);
    const accepted = [];
    for (let i = 0; i < 3; i += 1) {
      accepted.push(await EventProducerService.ingestAndPublishPaymentFailure(event(B.id, { idempotencyKey: `relay_${uniq()}` })));
    }
    assert.ok(accepted.every((r) => r.status === 'accepted'));
    for (const r of accepted) await makeDue(r.eventId);

    const failing = await relayFor(B.id).runOnce();
    const mine = failing.results.filter((r) => accepted.some((a) => a.eventId === r.eventId));
    assert.strictEqual(mine.length, 3);
    assert.ok(mine.every((r) => !r.published));
    for (const r of accepted) {
      const [row] = await outboxFor(r.eventId);
      assert.strictEqual(row.status, 'pending');
      assert.strictEqual(row.attempts, 1);
      const { rows: [due] } = await pool.query('SELECT next_attempt_at > now() + interval \'30 seconds\' AS later FROM event_outbox WHERE id = $1', [row.id]);
      assert.strictEqual(due.later, true, 'backed off');
    }
    assert.strictEqual((await relayFor(B.id).runOnce()).results.filter((r) => accepted.some((a) => a.eventId === r.eventId)).length, 0, 'not retried before the backoff');

    // Kafka is back; two relays race for the same rows.
    __setOutboxPublishersForTests(recordingPublisher);
    for (const r of accepted) await makeDue(r.eventId);
    const [p1, p2] = await Promise.all([relayFor(B.id, 'relay-1').runOnce(), relayFor(B.id, 'relay-2').runOnce()]);
    const claimed = [...p1.results, ...p2.results].filter((r) => accepted.some((a) => a.eventId === r.eventId));
    assert.strictEqual(claimed.length, 3, 'each message claimed by exactly one relay');
    for (const r of accepted) {
      assert.strictEqual(publishesOf(r.eventId), 1);
      assert.strictEqual((await outboxFor(r.eventId))[0].status, 'published');
      assert.strictEqual((await outboxFor(r.eventId))[0].attempts, 2);
    }
  });

  it('different merchants with the same external id are independent events', async () => {
    const key = `shared_${uniq()}`;
    const a = await EventProducerService.ingestAndPublishPaymentFailure(event(A.id, { idempotencyKey: key }));
    const b = await EventProducerService.ingestAndPublishPaymentFailure(event(B.id, { idempotencyKey: key }));
    assert.strictEqual(a.status, 'queued');
    assert.strictEqual(b.status, 'queued', 'B is not a duplicate of A');
    assert.notStrictEqual(a.eventId, b.eventId, 'Kafka event ids never collide across merchants');
    assert.notStrictEqual(a.transactionId, b.transactionId);
    assert.strictEqual(a.transaction.merchantId, A.id);
    assert.strictEqual(b.transaction.merchantId, B.id);
    assert.strictEqual((await ledgerRow(A.id, 'api', key)).transaction_id, a.transactionId);
    assert.strictEqual((await ledgerRow(B.id, 'api', key)).transaction_id, b.transactionId);

    // Even a client-supplied UUID eventId shared by two merchants cannot collide downstream.
    const sharedUuid = crypto.randomUUID();
    const ua = await EventProducerService.ingestAndPublishPaymentFailure(event(A.id, { eventId: sharedUuid }));
    const ub = await EventProducerService.ingestAndPublishPaymentFailure(event(B.id, { eventId: sharedUuid }));
    assert.notStrictEqual(ua.eventId, ub.eventId);
    assert.strictEqual(publishesOf(ua.eventId), 1);
    assert.strictEqual(publishesOf(ub.eventId), 1);
  });

  it('legitimate distinct events (no key, or different keys) are all accepted', async () => {
    const email = `distinct.${uniq()}@example.com`;
    const base = event(A.id, { customer: { name: 'Distinct', email } });
    const r1 = await EventProducerService.ingestAndPublishPaymentFailure(base);
    const r2 = await EventProducerService.ingestAndPublishPaymentFailure(base);
    const r3 = await EventProducerService.ingestAndPublishPaymentFailure({ ...base, idempotencyKey: `k1_${uniq()}` });
    const r4 = await EventProducerService.ingestAndPublishPaymentFailure({ ...base, idempotencyKey: `k2_${uniq()}` });
    assert.deepStrictEqual([r1, r2, r3, r4].map((r) => r.status), ['queued', 'queued', 'queued', 'queued']);
    assert.strictEqual(new Set([r1, r2, r3, r4].map((r) => r.transactionId)).size, 4);
    assert.strictEqual(await txCount(A.id, email), 4);

    // Batch simulation keeps working, and a retried batch with the same key repeats nothing.
    const key = `batch_${uniq()}`;
    const batch1 = await http.post('/api/simulate/batch', {}, { headers: { ...bearer(adminA.token), 'Idempotency-Key': key } });
    assert.strictEqual(batch1.status, 200, JSON.stringify(batch1.data));
    assert.strictEqual(batch1.data.queuedCount, 5);
    const batch2 = await http.post('/api/simulate/batch', {}, { headers: { ...bearer(adminA.token), 'Idempotency-Key': key } });
    assert.strictEqual(batch2.data.duplicateCount, 5);
    assert.deepStrictEqual(batch2.data.data.map((r) => r.transactionId), batch1.data.data.map((r) => r.transactionId));
    const noKey = await http.post('/api/simulate/batch', {}, { headers: bearer(adminA.token) });
    assert.strictEqual(noKey.data.queuedCount, 5, 'without a key every batch is new');
  });

  describe('Razorpay per-merchant webhook (payment.failed for payments RecoverIQ did not create)', () => {
    const failedEvent = (email, paymentId) => ({
      id: `evt_${uniq()}`,
      event: 'payment.failed',
      payload: { payment: { entity: {
        id: paymentId, order_id: `order_${uniq()}`, amount: 250000, currency: 'INR', method: 'card', email, contact: '+919999999999',
        error_code: 'BAD_REQUEST_ERROR', error_reason: 'payment_failed_insufficient_funds', notes: { customer_name: 'Webhook Customer' },
      } } },
    });
    const deliver = (merchant, body, deliveryId) => {
      const raw = JSON.stringify(body);
      return http.post(`/api/webhooks/razorpay/${merchant.id}`, raw, {
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sign(raw, merchant.webhookSecret), 'X-Razorpay-Event-Id': deliveryId },
      });
    };

    it('signature verification is unchanged; redeliveries and repeats are deduplicated durably per merchant', async () => {
      const email = `wh.${uniq()}@example.com`;
      const paymentId = `pay_${uniq()}`;
      const body = failedEvent(email, paymentId);
      const bad = await http.post(`/api/webhooks/razorpay/${A.id}`, JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'deadbeef', 'X-Razorpay-Event-Id': `evt_${uniq()}` },
      });
      assert.strictEqual(bad.status, 401);
      assert.strictEqual(await txCount(A.id, email), 0);

      const deliveryId = `evt_${uniq()}`;
      const first = await deliver(A, body, deliveryId);
      assert.strictEqual(first.status, 200);
      assert.strictEqual(first.data.result.status, 'queued');
      const sameDelivery = await deliver(A, body, deliveryId);
      assert.strictEqual(sameDelivery.data.duplicate, true, 'original redelivery response shape');
      const newDeliverySamePayment = await deliver(A, failedEvent(email, paymentId), `evt_${uniq()}`);
      assert.strictEqual(newDeliverySamePayment.data.result.status, 'duplicate');
      const otherMerchant = await deliver(B, failedEvent(email, paymentId), `evt_${uniq()}`);
      assert.strictEqual(otherMerchant.data.result.status, 'queued', 'tenant B is independent');
      assert.strictEqual(await txCount(A.id, email), 1);
      assert.strictEqual(await txCount(B.id, email), 1);
      assert.strictEqual((await ledgerRow(A.id, 'razorpay_webhook', paymentId)).status, 'accepted');
    });

    it('a crash after the delivery was recorded but before ingestion no longer loses the payment', async () => {
      const email = `whcrash.${uniq()}@example.com`;
      const paymentId = `pay_${uniq()}`;
      const body = failedEvent(email, paymentId);
      const deliveryId = `evt_${uniq()}`;

      // First delivery: recorded, then the ingestion fails (stands in for the process dying there).
      const original = EventProducerService.ingestAndPublishPaymentFailure;
      EventProducerService.ingestAndPublishPaymentFailure = async () => { throw new Error('process died (test)'); };
      try {
        const failed = await deliver(A, body, deliveryId);
        assert.strictEqual(failed.status, 500);
      } finally {
        EventProducerService.ingestAndPublishPaymentFailure = original;
      }
      assert.strictEqual(await txCount(A.id, email), 0);
      const { rows: [rec] } = await pool.query('SELECT result FROM razorpay_webhook_events WHERE event_id = $1', [`${A.id}:${deliveryId}`]);
      assert.strictEqual(rec.result, 'unknown_order', 'the hand-off was recorded with the delivery');

      // Razorpay redelivers the same delivery: previously a 'duplicate' (payment lost), now ingested once.
      const redelivery = await deliver(A, body, deliveryId);
      assert.strictEqual(redelivery.status, 200);
      assert.strictEqual(redelivery.data.result.status, 'queued');
      assert.strictEqual(await txCount(A.id, email), 1);
      const again = await deliver(A, body, deliveryId);
      assert.strictEqual(again.data.duplicate, true);
      assert.strictEqual(await txCount(A.id, email), 1);
    });
  });

  it('tenant isolation: a relay scoped to one merchant never publishes another merchant\'s messages', async () => {
    __setOutboxPublishersForTests(brokerDown);
    const a = await EventProducerService.ingestAndPublishPaymentFailure(event(A.id, { idempotencyKey: `iso_${uniq()}` }));
    const b = await EventProducerService.ingestAndPublishPaymentFailure(event(B.id, { idempotencyKey: `iso_${uniq()}` }));
    __setOutboxPublishersForTests(recordingPublisher);
    await makeDue(a.eventId);
    await makeDue(b.eventId);
    const passA = await relayFor(A.id).runOnce();
    assert.ok(passA.results.some((r) => r.eventId === a.eventId));
    assert.ok(!passA.results.some((r) => r.eventId === b.eventId));
    assert.strictEqual((await outboxFor(b.eventId))[0].status, 'pending');
    assert.strictEqual((await outboxFor(a.eventId))[0].merchant_id, A.id);
    await relayFor(B.id).runOnce();
    assert.strictEqual((await outboxFor(b.eventId))[0].status, 'published');
    assert.strictEqual((await ledgerRow(B.id, 'api', b.idempotencyKey)).merchant_id, B.id);
  });
});
