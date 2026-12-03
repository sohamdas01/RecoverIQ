/**
 * Durable (PostgreSQL) Kafka event idempotency: processed_events, migration 0005.
 *
 * Background: event idempotency used to live only in Redis with a 24h TTL, and consumers default to
 * reading a new group's topic from the beginning. Test runs that started fresh groups re-read real
 * merchant events whose Redis keys had expired and re-ran them (incident bb8b9991 / 88de2f62).
 *
 * Under test: an event's business effects are applied at most once per logical consumer no matter
 * how often or how concurrently it is delivered, whether Redis remembers it, or whether the consumer
 * restarts / its offsets are reset; DLQ replays are explicit, audited and recorded once; the offset is
 * committed only after the database outcome is durable; tenants stay isolated.
 *
 * Everything runs on isolated 'recoveriq-test.*' topics (set by tests/helpers/run-tests.mjs), on a
 * per-test topic for the restart / offset-reset scenario, and on throwaway test merchants only.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { processOutcomeMessage, startOutcomeConsumer, stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { processPaymentMessage, stopRecoveryConsumer } from '../kafka/consumers/recovery.consumer.js';
import { EVENT_TYPES, OUTCOME_TYPES } from '../kafka/schemas/events.schema.js';
import { routeToDlq } from '../kafka/dlq.service.js';
import { replayDlqEvent } from '../kafka/replay.service.js';
import { createConsumer, getAdmin, getProducer, disconnectKafka } from '../kafka/kafka.client.js';
import { config } from '../services/config/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction, getTransactionById } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { CONSUMERS, getProcessedEvent } from '../db/queries/processed-events.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis, forgetIdempotencyMarker, hasIdempotencyMarker } from '../redis/redis.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { withProvenanceIfRecovered } from './helpers/payment-provenance-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txOf = async (id) => (await getTransactionById(id)).transaction;
const msg = (payload, offset = '0') => ({ value: Buffer.from(JSON.stringify(payload)), offset, headers: {} });

const outcomeEvent = (tx, caseId, kind = 'recovered', extra = {}) => ({
  eventId: crypto.randomUUID(),
  version: 1,
  currency: 'INR',
  occurredAt: new Date().toISOString(),
  transactionId: tx.id,
  caseId,
  customerId: tx.customerId,
  toolName: 'attempt_recovery',
  ...(kind === 'recovered'
    ? { eventType: EVENT_TYPES.RECOVERY_COMPLETED, outcome: OUTCOME_TYPES.RECOVERED, recoveredAmount: parseFloat(tx.amount) }
    : { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED }),
  ...extra,
});

const paymentEvent = (tx, extra = {}) => ({
  eventId: crypto.randomUUID(),
  eventType: EVENT_TYPES.PAYMENT_FAILED,
  occurredAt: new Date().toISOString(),
  transactionId: tx.id,
  customerId: tx.customerId,
  payload: { amount: parseFloat(tx.amount), currency: 'INR', paymentMethod: 'upi', failureReason: 'bank_outage', attemptCount: 1 },
  version: 1,
  ...extra,
});

// A recovered outcome is delivered as a verified Razorpay webhook publishes it, backed by a seeded
// paid order (the consumer verifies it); every other outcome is delivered unchanged.
const deliverOutcome = async (payload, extra = {}) => processOutcomeMessage({
  topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: msg(await withProvenanceIfRecovered(payload)), consumer: null, retryConfig: { jitter: false, maxRetries: 1 }, ...extra,
});
const deliverPayment = (payload, extra = {}) => processPaymentMessage({
  topic: config.kafka.paymentEventsTopic, partition: 0, message: msg(payload), consumer: null, retryConfig: { jitter: false }, ...extra,
});

const auditsFor = async (outcomeEventId) =>
  (await pool.query("SELECT * FROM messages WHERE details->>'outcomeEventId' = $1", [outcomeEventId])).rows;
const casesForEvent = async (eventId) =>
  (await pool.query("SELECT id FROM decisions WHERE agent_analyst_response->'lineage'->>'originalEventId' = $1", [eventId])).rows;

async function seedMerchant(label) {
  const merchant = await createTestMerchant(`Idem ${label}`);
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Idem ${label} ${uniq()}`, email: `idem.${label}.${uniq()}@example.com` });
  const payment = (status = 'failed', amount = 2499) => createTransaction({
    merchantId: merchant.id, customerId: customer.id, amount, currency: 'INR', paymentMethod: 'upi', status, failureReason: 'bank_outage', attemptCount: 1,
  });
  const addCase = (tx, status = 'executed', guardrail = 'ALLOW') => createDecision({
    transactionId: tx.id, recommendedAction: 'attempt_recovery', guardrailResult: guardrail, status, mlScore: 0.6, reasoning: 'Seeded for idempotency test',
  });
  return { merchant, customer, payment, addCase };
}

describe('Durable Kafka event idempotency (processed_events)', () => {
  let originalPost;
  let A;
  let B;

  before(async () => {
    // Agents / ML answer from their offline fallbacks: no external calls, deterministic and fast.
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };
    A = await seedMerchant('A');
    B = await seedMerchant('B');
  });

  after(async () => {
    axios.post = originalPost;
    await stopOutcomeConsumer();
    await stopRecoveryConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('runs only on isolated test topics, and a test process cannot subscribe to a real topic', async () => {
    for (const t of [config.kafka.paymentEventsTopic, config.kafka.recoveryOutcomesTopic, config.kafka.deadLetterTopic]) {
      assert.ok(t.startsWith('recoveriq-test.'), `${t} is a test topic`);
    }
    const c = createConsumer({ groupId: `recoveriq-test.guard-${uniq()}` });
    await assert.rejects(() => c.subscribe({ topic: 'payment-events', fromBeginning: true }), /Refusing to consume 'payment-events'/);
  });

  it('the same outcome event delivered repeatedly is applied exactly once', async () => {
    const tx = await A.payment();
    const c = await A.addCase(tx);
    const ev = outcomeEvent(tx, c.id);
    const first = await deliverOutcome(ev);
    assert.strictEqual(first.success, true);
    assert.ok(!first.skipped);
    for (let i = 0; i < 3; i += 1) {
      const again = await deliverOutcome(ev);
      assert.strictEqual(again.skipped, true);
      assert.strictEqual(again.reason, 'duplicate_event_id');
    }
    assert.strictEqual((await auditsFor(ev.eventId)).length, 1);
    const row = await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, ev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.merchant_id, A.merchant.id);
  });

  it('an expired Redis key cannot cause a second application (database is the source of truth)', async () => {
    const tx = await A.payment();
    const c = await A.addCase(tx);
    const ev = outcomeEvent(tx, c.id, 'failed');
    await deliverOutcome(ev);
    const key = `idempotency:outcome_processed:${ev.eventId}`;
    assert.strictEqual(await hasIdempotencyMarker(key), true, 'fast-path marker written after commit');
    await forgetIdempotencyMarker(key); // what a TTL expiry does

    const again = await deliverOutcome(ev);
    assert.strictEqual(again.skipped, true);
    assert.strictEqual(again.source, 'database');
    assert.strictEqual((await auditsFor(ev.eventId)).length, 1);

    // Same for a payment event: the recovery pipeline never runs twice for one event.
    const ptx = await A.payment();
    const pev = paymentEvent(ptx);
    const run = await deliverPayment(pev);
    assert.strictEqual(run.success, true);
    await forgetIdempotencyMarker(`idempotency:recovery_processed:${pev.eventId}`);
    const rerun = await deliverPayment(pev);
    assert.strictEqual(rerun.skipped, true);
    assert.strictEqual(rerun.source, 'database');
    assert.strictEqual((await casesForEvent(pev.eventId)).length, 1);
    const row = await getProcessedEvent(CONSUMERS.RECOVERY_PIPELINE, pev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.result.caseId, run.decisionId);
  });

  it('concurrent duplicate deliveries: exactly one applies the event', async () => {
    const tx = await A.payment();
    const c = await A.addCase(tx);
    const ev = outcomeEvent(tx, c.id);
    const results = await Promise.all(Array.from({ length: 6 }, () => deliverOutcome(ev)));
    assert.strictEqual(results.filter((r) => r.success && !r.skipped).length, 1);
    assert.strictEqual(results.filter((r) => r.skipped).length, 5);
    assert.strictEqual((await auditsFor(ev.eventId)).length, 1);

    const ptx = await A.payment();
    const pev = paymentEvent(ptx);
    const runs = await Promise.all(Array.from({ length: 3 }, () => deliverPayment(pev)));
    assert.strictEqual(runs.filter((r) => r.success && !r.skipped).length, 1);
    assert.ok(runs.filter((r) => r.skipped).every((r) => ['in_progress', 'duplicate_event_id'].includes(r.reason)));
    assert.strictEqual((await casesForEvent(pev.eventId)).length, 1, 'one case, one possible charge');
  });

  it('outcome events out of order, with duplicates, end recovered and apply each event once', async () => {
    const tx = await A.payment();
    const ok = await A.addCase(tx);
    const bad = await A.addCase(tx);
    const failed = outcomeEvent(tx, bad.id, 'failed');
    const recovered = outcomeEvent(tx, ok.id, 'recovered');
    for (const ev of [failed, recovered, failed, recovered, failed]) await deliverOutcome(ev);
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
    assert.strictEqual((await auditsFor(failed.eventId)).length, 1);
    assert.strictEqual((await auditsFor(recovered.eventId)).length, 1);
  });

  it('recovery followed by a duplicate failure event: the duplicate is skipped, no new case, still recovered', async () => {
    const tx = await A.payment();
    const pev = paymentEvent(tx);
    const run = await deliverPayment(pev);
    assert.strictEqual(run.success, true);
    // The payment then settles (e.g. its outcome is reconciled as recovered).
    await deliverOutcome(outcomeEvent(tx, run.decisionId, 'recovered'));
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');

    await forgetIdempotencyMarker(`idempotency:recovery_processed:${pev.eventId}`);
    const dup = await deliverPayment(pev); // the incident: the same failure event delivered again
    assert.strictEqual(dup.skipped, true);
    assert.strictEqual((await casesForEvent(pev.eventId)).length, 1);
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
  });

  it('database failure before commit: nothing applied, recorded as dead-lettered, offset committed only after the DLQ write', async () => {
    const tx = await A.payment();
    const c = await A.addCase(tx);
    const ev = outcomeEvent(tx, c.id);
    const commits = [];
    const fakeConsumer = {
      commitOffsets: async (offsets) => {
        commits.push({ offsets, ledger: (await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, ev.eventId))?.status, txStatus: (await txOf(tx.id)).status });
      },
    };
    const res = await deliverOutcome(ev, {
      consumer: fakeConsumer,
      hooks: { beforeCommit: async () => { throw new Error('simulated database failure before COMMIT'); } },
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.routedToDlq, true);
    assert.ok(res.dlqEventId);
    assert.strictEqual((await txOf(tx.id)).status, 'failed', 'every business write rolled back');
    assert.strictEqual((await auditsFor(ev.eventId)).length, 0);
    assert.strictEqual(commits.length, 1);
    assert.strictEqual(commits[0].ledger, 'dead_lettered', 'the event is durably accounted for before its offset is committed');

    // A redelivery (or offset reset) does not silently re-apply it: only an operator replay does.
    const again = await deliverOutcome(ev);
    assert.strictEqual(again.skipped, true);
    assert.strictEqual(again.reason, 'dead_lettered');

    // Success path: at commit time the ledger row and the business change are already durable.
    const tx2 = await A.payment();
    const c2 = await A.addCase(tx2);
    const ev2 = outcomeEvent(tx2, c2.id);
    const commits2 = [];
    await deliverOutcome(ev2, {
      consumer: { commitOffsets: async () => commits2.push({ ledger: (await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, ev2.eventId))?.status, txStatus: (await txOf(tx2.id)).status }) },
    });
    assert.deepStrictEqual(commits2, [{ ledger: 'completed', txStatus: 'recovered' }]);
  });

  it('DLQ replay: explicit, recorded once, its own event identity, refused for already-completed originals unless forced', async () => {
    // An outcome that failed and went to the DLQ.
    const tx = await A.payment();
    const c = await A.addCase(tx);
    const ev = outcomeEvent(tx, c.id);
    const failed = await deliverOutcome(ev, { hooks: { beforeCommit: async () => { throw new Error('simulated failure'); } } });
    assert.strictEqual(failed.routedToDlq, true);

    // Operator replay: a NEW event id that points back to the original and the DLQ record.
    const replay = await replayDlqEvent(failed.dlqEventId, { replayedBy: 'test_operator' });
    assert.strictEqual(replay.success, true);
    assert.notStrictEqual(replay.replayEventId, ev.eventId);
    assert.strictEqual(replay.originalEventId, ev.eventId);
    const replayRow = await getProcessedEvent(CONSUMERS.DLQ_REPLAY, failed.dlqEventId);
    assert.strictEqual(replayRow.status, 'completed');
    assert.strictEqual(replayRow.result.replayedBy, 'test_operator');
    const replayAudit = (await pool.query("SELECT * FROM messages WHERE transaction_id = $1 AND event_taken = 'event_replayed'", [tx.id])).rows;
    assert.strictEqual(replayAudit.length, 1);

    // A second replay of the same DLQ record is refused (durably, not just by Redis).
    await assert.rejects(() => replayDlqEvent(failed.dlqEventId, { replayedBy: 'test_operator' }), (err) => err.statusCode === 409);

    // The consumer applies the replayed event once, with its lineage recorded.
    const replayed = { ...ev, eventId: replay.replayEventId, isReplay: true, originalEventId: ev.eventId, replayedFromDlqId: failed.dlqEventId };
    const applied = await deliverOutcome(replayed);
    assert.ok(applied.success && !applied.skipped);
    assert.strictEqual((await deliverOutcome(replayed)).skipped, true);
    const appliedRow = await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, replay.replayEventId);
    assert.strictEqual(appliedRow.original_event_id, ev.eventId);
    assert.strictEqual(appliedRow.replayed_from_dlq_id, failed.dlqEventId);
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');

    // A DLQ record whose original event already took effect cannot be replayed by accident ...
    const done = outcomeEvent(tx, c.id, 'failed');
    await deliverOutcome(done);
    const dlq = await routeToDlq({
      topic: config.kafka.recoveryOutcomesTopic, partition: 0, offset: '0', error: new Error('late duplicate'), failureType: 'database_error',
      retryCount: 0, originalPayload: done, originalEventId: done.eventId, transactionId: tx.id,
    });
    await assert.rejects(() => replayDlqEvent(dlq.eventId, { replayedBy: 'test_operator' }), (err) => err.code === 'ORIGINAL_ALREADY_PROCESSED');
    // ... only explicitly, and even then payment state rules still apply (recovered stays recovered).
    const forced = await replayDlqEvent(dlq.eventId, { replayedBy: 'test_operator', force: true });
    assert.strictEqual(forced.success, true);
    assert.strictEqual((await getProcessedEvent(CONSUMERS.DLQ_REPLAY, dlq.eventId)).result.forced, true);
    await deliverOutcome({ ...done, eventId: forced.replayEventId, isReplay: true, originalEventId: done.eventId, replayedFromDlqId: dlq.eventId });
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
  });

  it('tenant isolation: each merchant\'s events are recorded and applied only for that merchant', async () => {
    const aTx = await A.payment();
    const bTx = await B.payment();
    const aCase = await A.addCase(aTx);
    const bCase = await B.addCase(bTx);
    const aEv = outcomeEvent(aTx, aCase.id);
    const bEv = outcomeEvent(bTx, bCase.id, 'failed');
    await deliverOutcome(aEv);
    await deliverOutcome(bEv);
    assert.strictEqual((await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, aEv.eventId)).merchant_id, A.merchant.id);
    assert.strictEqual((await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, bEv.eventId)).merchant_id, B.merchant.id);
    assert.strictEqual((await txOf(aTx.id)).status, 'recovered');
    assert.strictEqual((await txOf(bTx.id)).status, 'failed', "merchant A's events never touch merchant B");
    // Duplicate deliveries of B's event stay B-only and are skipped.
    assert.strictEqual((await deliverOutcome(bEv)).skipped, true);
    assert.strictEqual((await txOf(aTx.id)).status, 'recovered');
  });

  it('consumer restart and offset reset on a real (isolated) topic never re-apply an event', async () => {
    const topic = `recoveriq-test.idem-${uniq()}`;
    const groupId = `recoveriq-test.idem-group-${uniq()}`;
    const admin = await getAdmin();
    await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }], waitForLeaders: true });
    try {
      const tx = await A.payment();
      const c = await A.addCase(tx);
      const ev = await withProvenanceIfRecovered(outcomeEvent(tx, c.id)); // published to Kafka as the webhook would
      const producer = await getProducer();
      await producer.send({ topic, messages: [{ key: tx.id, value: JSON.stringify(ev) }] });
      const high = Number((await admin.fetchTopicOffsets(topic))[0].high);

      const caughtUp = async (group) => {
        for (let i = 0; i < 60; i += 1) {
          const [t] = await admin.fetchOffsets({ groupId: group, topics: [topic] });
          if (Number(t.partitions[0].offset) >= high) return true;
          await sleep(250);
        }
        return false;
      };
      const runWorker = async (group) => {
        const w = await startOutcomeConsumer({ groupId: group, topic, fromBeginning: true });
        assert.ok(await caughtUp(group), `${group} consumed the topic`);
        await w.stop();
        await w.disconnect();
      };

      await runWorker(groupId); // first delivery: applied
      assert.strictEqual((await auditsFor(ev.eventId)).length, 1);
      assert.strictEqual((await txOf(tx.id)).status, 'recovered');

      await forgetIdempotencyMarker(`idempotency:outcome_processed:${ev.eventId}`);
      await admin.resetOffsets({ groupId, topic, earliest: true }); // offset reset
      await runWorker(groupId); // consumer restart re-reads the event
      await runWorker(`recoveriq-test.idem-new-group-${uniq()}`); // a brand-new group from the beginning

      assert.strictEqual((await auditsFor(ev.eventId)).length, 1, 'applied exactly once across restart, reset and a new group');
      assert.strictEqual((await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, ev.eventId)).attempts, 1);
    } finally {
      await admin.deleteTopics({ topics: [topic] }).catch(() => {});
    }
  });
});
