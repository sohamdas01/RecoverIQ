/**
 * Safe recovery of expired event-processing leases (processed_events, migration 0006).
 *
 * A crash is simulated faithfully: the worker's run is frozen forever at a chosen point (a hook that
 * never resolves), exactly like a process that died there. Nothing after that point runs: no catch
 * block, no ledger update, no offset commit. The lease is then expired on the database clock and the
 * lease sweeper (or a Kafka redelivery) takes over.
 *
 * The pipeline's action is attempt_recovery, which is refused at execution (RULE_DIRECT_RETRY_DISABLED):
 * the pipeline still runs end to end (case, action row, outcome), but no payment is ever attempted, so
 * transactions.attempt_count stays at its seeded value and the payment stays 'failed'. Exactly-once
 * processing is checked on the case and its single action row.
 *
 * Isolation: throwaway test merchants only; ledger rows carry a per-run topic name
 * ('recoveriq-test.lease-<id>') that the sweepers are scoped to; outcome publishing uses an in-memory
 * recorder (no Kafka). Only DLQ routing writes to Kafka, to the isolated 'recoveriq-test.*' DLQ topic.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { processPaymentMessage, stopRecoveryConsumer } from '../kafka/consumers/recovery.consumer.js';
import { outcomeEventIdFor, RESOLUTIONS, RULE_EXECUTION_INTERRUPTED } from '../kafka/consumers/recovery-pipeline.runner.js';
import { LeaseSweeperWorker } from '../kafka/lease-sweeper.worker.js';
import { routeToDlq } from '../kafka/dlq.service.js';
import { replayDlqEvent } from '../kafka/replay.service.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { EVENT_TYPES, OUTCOME_TYPES } from '../kafka/schemas/events.schema.js';
import { config } from '../services/config/index.js';
import { RULE_IDS } from '../services/policy/index.js';
import { metrics } from '../services/metrics/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { CONSUMERS, getProcessedEvent } from '../db/queries/processed-events.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
// Seeded attempt_count: unchanged by every run, because no payment attempt is ever made.
const NO_PAYMENT = 1;
/** The case's single action: invoked once, refused, never a payment. */
const assertRefusedOnce = (c) => {
  assert.strictEqual(c.actions.length, 1, 'the tool was invoked exactly once');
  assert.strictEqual(c.actions[0].status, 'skipped');
  assert.strictEqual(c.actions[0].result.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
};
const RUN_TOPIC = `${config.kafka.testTopicPrefix}lease-${uniq()}`;
const never = () => new Promise(() => {});
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

// Fixed, high-confidence attempt_recovery proposal on a small amount: the Policy Engine ALLOWs it, so
// the tool is invoked (and refused: direct automated retry is disabled). No ML / agent services are called.
const ALLOW_ATTEMPT = Object.freeze({
  mlPrediction: { probability: 0.92, model_version: 'lease-test', reason_codes: [], attributions: [] },
  agent1Analysis: { agentName: 'LeaseTest', recommendation: 'attempt_recovery', confidence: 0.95, rationale: 'lease recovery test', reasonCodes: [] },
  agent2Proposal: { agentName: 'LeaseTest', proposedAction: 'attempt_recovery', parameters: {}, confidence: 0.95, rationale: 'lease recovery test', reasonCodes: [] },
});

function recorder() {
  const published = [];
  return { published, publishOutcome: async (payload) => { published.push(payload); return { ok: true }; } };
}

const paymentEvent = (tx) => ({
  eventId: crypto.randomUUID(),
  eventType: EVENT_TYPES.PAYMENT_FAILED,
  occurredAt: new Date().toISOString(),
  transactionId: tx.id,
  customerId: tx.customerId,
  payload: { amount: parseFloat(tx.amount), currency: 'INR', paymentMethod: 'upi', failureReason: 'bank_outage', attemptCount: 1 },
  version: 1,
});

const msg = (payload, offset = '0') => ({ value: Buffer.from(JSON.stringify(payload)), offset, headers: {} });

/** Delivers a payment event the way the consumer does (no Kafka consumer object, recorder publisher). */
const deliver = (ev, { hooks = null, deps = null, consumer = null } = {}) => processPaymentMessage({
  topic: RUN_TOPIC,
  partition: 0,
  message: msg(ev),
  consumer,
  consumerGroup: 'recoveriq-test.lease-group',
  retryConfig: { jitter: false, maxRetries: 1, entityRecheckRetries: 1, entityRecheckDelayMs: 1 },
  hooks,
  deps,
  orchestratorOptions: ALLOW_ATTEMPT,
});

/** Starts a worker run that dies (freezes forever) at `stage`; resolves once it got there. */
async function crashAt(ev, stage) {
  const reached = deferred();
  const hooks = { checkpoint: async (s) => { if (s === stage) { reached.resolve(); await never(); } } };
  deliver(ev, { hooks, deps: recorder() }); // never settles: the "process" is gone
  await reached.promise;
}

/** Starts a worker run that dies before the pipeline makes anything durable (ML / agents stage). */
async function crashBeforeCase(ev) {
  const reached = deferred();
  const deps = { ...recorder(), orchestrator: { orchestrateRecovery: async () => { reached.resolve(); await never(); } } };
  deliver(ev, { deps });
  await reached.promise;
}

/** Expires the event's lease on the database clock (throwaway test row). */
const expireLease = (eventId, ago = '1 hour') => pool.query(
  `UPDATE processed_events SET lease_expires_at = now() - $2::interval
    WHERE consumer = 'recovery_pipeline' AND event_id = $1 AND status = 'processing'`,
  [eventId, ago]
);

const ledger = (eventId) => getProcessedEvent(CONSUMERS.RECOVERY_PIPELINE, eventId);
const casesFor = async (eventId) => (await pool.query(
  `SELECT d.*, (SELECT json_agg(a ORDER BY a.executed_at) FROM actions a WHERE a.decision_id = d.id) AS actions
     FROM decisions d WHERE d.agent_analyst_response->'lineage'->>'pipelineEventId' = $1`, [eventId])).rows;
const payState = async (txId) => (await pool.query(
  'SELECT status, attempt_count, last_recovery_attempt_at FROM transactions WHERE id = $1', [txId])).rows[0];
const auditTrail = async (txId, type) => (await pool.query(
  'SELECT * FROM messages WHERE transaction_id = $1 AND event_taken = $2 ORDER BY created_at', [txId, type])).rows;

function sweeper(extra = {}) {
  const rec = recorder();
  const worker = new LeaseSweeperWorker({
    settings: { topic: RUN_TOPIC, backoffBaseSeconds: 0, maxAttempts: 3, batchSize: 20, leaseSeconds: 120, ...(extra.settings || {}) },
    deps: { publishOutcome: rec.publishOutcome, ...(extra.deps || {}) },
    orchestratorOptions: ALLOW_ATTEMPT,
    workerId: extra.workerId,
  });
  return { worker, published: rec.published };
}

async function seedMerchant(label) {
  const merchant = await createTestMerchant(`Lease ${label}`);
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Lease ${label} ${uniq()}`, email: `lease.${label}.${uniq()}@example.com` });
  const payment = (amount = 499) => createTransaction({
    merchantId: merchant.id, customerId: customer.id, amount, currency: 'INR', paymentMethod: 'upi', status: 'failed', failureReason: 'bank_outage', attemptCount: 1,
  });
  return { merchant, customer, payment };
}

describe('Expired event-lease recovery (crash safety, no duplicate payments)', () => {
  let originalPost;
  let A;
  let B;

  before(async () => {
    assert.ok(RUN_TOPIC.startsWith('recoveriq-test.'));
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };
    A = await seedMerchant('A');
    B = await seedMerchant('B');
  });

  after(async () => {
    axios.post = originalPost;
    await stopRecoveryConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('baseline: an uninterrupted run invokes the (refused) payment tool once, with a stable outcome id and action idempotency key', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    const rec = recorder();
    const res = await deliver(ev, { deps: rec });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.strictEqual(res.guardrailDecision, 'ALLOW', 'test fixture must reach the payment tool');
    assert.strictEqual(res.outcome, OUTCOME_TYPES.BLOCKED, 'a refused direct retry is blocked, never recovered');
    assert.strictEqual(res.outcomeEventId, outcomeEventIdFor(ev.eventId));
    assert.strictEqual(rec.published.length, 1);
    assert.strictEqual(rec.published[0].outcome, OUTCOME_TYPES.BLOCKED);
    assert.strictEqual(rec.published[0].recoveredAmount, 0);
    const [c] = await casesFor(ev.eventId);
    assert.strictEqual(c.actions[0].tool_params.idempotencyKey, `${ev.eventId}:attempt_recovery`);
    assertRefusedOnce(c);
    assert.strictEqual(c.status, 'blocked');
    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.merchant_id, A.merchant.id);
    assert.strictEqual(row.payload.eventId, ev.eventId);
    const pay = await payState(tx.id);
    assert.strictEqual(pay.attempt_count, NO_PAYMENT, 'no gateway call');
    assert.strictEqual(pay.status, 'failed');
    assert.strictEqual(pay.last_recovery_attempt_at, null, 'a refused retry never claims the cooldown');
  });

  it('worker crash before anything durable: duplicate before expiry is skipped, the sweeper then runs it exactly once', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashBeforeCase(ev);

    // Kafka redelivers to another worker within seconds: the lease is still live.
    const early = await deliver(ev, { deps: recorder() });
    assert.strictEqual(early.skipped, true);
    assert.strictEqual(early.reason, 'in_progress');
    assert.strictEqual((await casesFor(ev.eventId)).length, 0);

    // A sweep before expiry finds nothing.
    const { worker, published } = sweeper();
    assert.strictEqual((await worker.runOnce()).claimed, 0);

    await expireLease(ev.eventId);
    const pass = await worker.runOnce();
    const mine = pass.results.find((r) => r.eventId === ev.eventId);
    assert.strictEqual(mine.resolution, RESOLUTIONS.PROCESSED);
    assert.strictEqual(mine.completed, true);
    assert.ok(pass.expired >= 1);

    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.attempts, 2);
    assert.strictEqual(row.result.recoveredBy, 'sweeper');
    const cases = await casesFor(ev.eventId);
    assert.strictEqual(cases.length, 1);
    assertRefusedOnce(cases[0]);
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT, 'no payment attempt');
    assert.strictEqual((await payState(tx.id)).status, 'failed');
    assert.deepStrictEqual(published.map((p) => p.eventId), [outcomeEventIdFor(ev.eventId)]);
    assert.strictEqual((await auditTrail(tx.id, 'event_lease_recovered')).length, 1);

    // Duplicate delivery after recovery: skipped, nothing new.
    const late = await deliver(ev, { deps: recorder() });
    assert.strictEqual(late.skipped, true);
    assert.strictEqual(late.reason, 'duplicate_event_id');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
  });

  it('duplicate delivery after expiry takes over the claim and resumes safely (no sweeper needed)', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashBeforeCase(ev);
    await expireLease(ev.eventId); // 1 hour ago: past the configured backoff too

    const rec = recorder();
    const res = await deliver(ev, { deps: rec });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.ok(!res.skipped);
    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.attempts, 2);
    assert.strictEqual((await casesFor(ev.eventId)).length, 1);
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
    assert.strictEqual((await auditTrail(tx.id, 'event_lease_recovered')).length, 1);
  });

  it('crash after the case was created but before the payment action: recorded as interrupted, nothing charged', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'decision_persisted');
    await expireLease(ev.eventId);

    const { worker, published } = sweeper();
    const pass = await worker.runOnce();
    assert.strictEqual(pass.results.find((r) => r.eventId === ev.eventId).resolution, RESOLUTIONS.INTERRUPTED);

    const [c] = await casesFor(ev.eventId);
    assert.strictEqual(c.status, 'blocked');
    assert.strictEqual(c.agent_analyst_response.executionGate.ruleId, RULE_EXECUTION_INTERRUPTED);
    const pay = await payState(tx.id);
    assert.strictEqual(pay.attempt_count, 1, 'no payment attempt was made');
    assert.strictEqual(pay.status, 'failed');
    assert.ok(pay.last_recovery_attempt_at, 'the fence took the attempt slot, so the frozen worker could never charge');
    assert.strictEqual(published.length, 1);
    assert.strictEqual(published[0].outcome, OUTCOME_TYPES.BLOCKED);
    assert.strictEqual(published[0].eventId, outcomeEventIdFor(ev.eventId));
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
  });

  it('crash after the refused direct retry returned but before its result was stored: recorded as interrupted, nothing charged', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'tool_executed');
    // The refused retry stamped no attempt, so the fence can prove no charge passed the gate.
    const atCrash = await payState(tx.id);
    assert.strictEqual(atCrash.attempt_count, NO_PAYMENT);
    assert.strictEqual(atCrash.last_recovery_attempt_at, null);
    await expireLease(ev.eventId);

    const { worker, published } = sweeper();
    const pass = await worker.runOnce();
    assert.strictEqual(pass.results.find((r) => r.eventId === ev.eventId).resolution, RESOLUTIONS.INTERRUPTED);
    const [c] = await casesFor(ev.eventId);
    assert.strictEqual(c.status, 'blocked');
    assert.strictEqual(c.actions.length, 1);
    assert.strictEqual(c.actions[0].status, 'skipped');
    const pay = await payState(tx.id);
    assert.strictEqual(pay.attempt_count, NO_PAYMENT);
    assert.strictEqual(pay.status, 'failed');
    assert.deepStrictEqual(published.map((p) => p.outcome), [OUTCOME_TYPES.BLOCKED]);
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
  });

  it('crash AFTER an attempt was stamped past the gate but before its result was stored: parked for reconciliation, never run again', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'tool_executed');
    // An attempt stamped after the action was created (e.g. a worker still on pre-fix code during a
    // deploy): the runner cannot rule out a charge, so it must park the event rather than guess.
    await pool.query('UPDATE transactions SET last_recovery_attempt_at = clock_timestamp() WHERE id = $1', [tx.id]);
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
    await expireLease(ev.eventId);

    const { worker, published } = sweeper();
    const pass = await worker.runOnce();
    assert.strictEqual(pass.results.find((r) => r.eventId === ev.eventId).resolution, RESOLUTIONS.RECONCILIATION_REQUIRED);

    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'reconciliation_required');
    assert.match(row.result.reconciliation.reason, /may have happened/);
    assert.strictEqual(row.result.reconciliation.evidence.idempotencyKey, `${ev.eventId}:attempt_recovery`);
    const [c] = await casesFor(ev.eventId);
    assert.strictEqual(c.actions[0].status, 'reconciliation_required');
    assert.strictEqual(published.length, 0, 'no outcome is invented for an unknown result');
    assert.strictEqual((await auditTrail(tx.id, 'reconciliation_required')).length, 1);

    // Nothing retries it: later sweeps and redeliveries leave it alone.
    assert.strictEqual((await worker.runOnce()).results.filter((r) => r.eventId === ev.eventId).length, 0);
    const dup = await deliver(ev, { deps: recorder() });
    assert.strictEqual(dup.skipped, true);
    assert.strictEqual(dup.reason, 'reconciliation_required');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT, 'no payment attempt in total');

    // And an operator replay of it is refused until a human reconciles it.
    const dlq = await routeToDlq({
      topic: config.kafka.paymentEventsTopic, partition: 0, offset: '0', error: new Error('test record'), failureType: 'transient_exhausted',
      originalPayload: ev, originalEventId: ev.eventId, transactionId: tx.id, customerId: tx.customerId,
    });
    await assert.rejects(() => replayDlqEvent(dlq.eventId, { replayedBy: 'lease-test' }), (err) => {
      assert.strictEqual(err.statusCode, 409);
      assert.strictEqual(err.code, 'ORIGINAL_REQUIRES_RECONCILIATION');
      return true;
    });
  });

  it('crash during outcome publishing: the checkpointed outcome is republished with the same eventId, payment not repeated', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'outcome_checkpointed');
    const checkpointed = (await ledger(ev.eventId)).result.outcomePayload;
    assert.strictEqual(checkpointed.eventId, outcomeEventIdFor(ev.eventId));
    await expireLease(ev.eventId);

    const { worker, published } = sweeper();
    const pass = await worker.runOnce();
    assert.strictEqual(pass.results.find((r) => r.eventId === ev.eventId).resolution, RESOLUTIONS.REPUBLISHED);
    assert.strictEqual(published.length, 1);
    assert.deepStrictEqual(published[0], checkpointed);
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
    assert.strictEqual((await casesFor(ev.eventId)).length, 1);
  });

  it('crash during final ledger completion (after publishing): finished without republishing a different outcome', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'outcome_published');
    await expireLease(ev.eventId);

    const { worker, published } = sweeper();
    await worker.runOnce();
    // Republished with the SAME eventId: the outcome consumer's ledger applies it once.
    assert.deepStrictEqual(published.map((p) => p.eventId), [outcomeEventIdFor(ev.eventId)]);
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
  });

  it('two simultaneous sweepers never claim the same event; every event is recovered exactly once', async () => {
    const events = [];
    for (let i = 0; i < 4; i += 1) {
      const tx = await A.payment();
      const ev = paymentEvent(tx);
      await crashBeforeCase(ev);
      await expireLease(ev.eventId);
      events.push({ tx, ev });
    }
    const s1 = sweeper({ workerId: 'sweeper-1' });
    const s2 = sweeper({ workerId: 'sweeper-2' });
    const [p1, p2] = await Promise.all([s1.worker.runOnce(), s2.worker.runOnce()]);
    const ids = new Set(events.map((e) => e.ev.eventId));
    const claimed = [...p1.results, ...p2.results].filter((r) => ids.has(r.eventId)).map((r) => r.eventId);
    assert.strictEqual(claimed.length, events.length, 'each stranded event claimed once in total');
    assert.strictEqual(new Set(claimed).size, events.length, 'no event claimed by both sweepers');
    for (const { tx, ev } of events) {
      const row = await ledger(ev.eventId);
      assert.strictEqual(row.status, 'completed');
      assert.strictEqual(row.attempts, 2);
      const cases = await casesFor(ev.eventId);
      assert.strictEqual(cases.length, 1);
      assertRefusedOnce(cases[0]);
      assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
    }
  });

  it('original worker completing while a sweeper recovers the same event: one completion, one case, same outcome id', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    const paused = deferred();
    const release = deferred();
    const hooks = { checkpoint: async (s) => { if (s === 'outcome_checkpointed') { paused.resolve(); await release.promise; } } };
    const slowRec = recorder();
    const slowWorker = deliver(ev, { hooks, deps: slowRec });
    await paused.promise;
    await expireLease(ev.eventId); // the slow worker overran its lease

    // The sweeper claims the event and, in the middle of its run (at its publish step), the original
    // worker wakes up and finishes completely before the sweeper continues.
    const published = [];
    let slowResult = null;
    const { worker } = sweeper({
      deps: {
        publishOutcome: async (payload) => {
          published.push(payload);
          release.resolve();
          slowResult = await slowWorker;
        },
      },
    });
    const pass = await worker.runOnce();

    assert.strictEqual(slowResult.success, true);
    const mine = pass.results.find((r) => r.eventId === ev.eventId);
    assert.strictEqual(mine.resolution, RESOLUTIONS.REPUBLISHED);
    assert.strictEqual(mine.completed, false, 'the original worker completed first; the sweeper never overwrites it');
    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.attempts, 2);
    assert.strictEqual((await casesFor(ev.eventId)).length, 1);
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT, 'no payment attempt');
    const ids = new Set([...slowRec.published, ...published].map((p) => p.eventId));
    assert.deepStrictEqual([...ids], [outcomeEventIdFor(ev.eventId)], 'every publish carries the same outcome id');
  });

  it('a stale worker cannot create a second case once a sweeper has re-run the event', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    // The original worker stalls in the analysis stage (before its case), overrunning its lease.
    const stalled = deferred();
    const resume = deferred();
    const slowDeps = {
      ...recorder(),
      orchestrator: {
        orchestrateRecovery: async (args) => {
          stalled.resolve();
          await resume.promise;
          const { RecoveryOrchestrator } = await import('../services/recovery/recovery.orchestrator.js');
          return RecoveryOrchestrator.orchestrateRecovery(args);
        },
      },
    };
    const slowWorker = deliver(ev, { deps: slowDeps });
    await stalled.promise;
    await expireLease(ev.eventId);
    const { worker } = sweeper();
    const pass = await worker.runOnce();
    assert.strictEqual(pass.results.find((r) => r.eventId === ev.eventId).resolution, RESOLUTIONS.PROCESSED);

    resume.resolve(); // the stale worker wakes up and tries to run the pipeline again
    const stale = await slowWorker;
    assert.strictEqual(stale.skipped, true);
    assert.strictEqual(stale.resolution, RESOLUTIONS.CONCURRENT_OWNER);
    assert.strictEqual((await casesFor(ev.eventId)).length, 1, 'unique index: one case per event');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT, 'no payment attempt');
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
  });

  it('maximum attempts: a stranded event that keeps failing before its case is dead-lettered through the DLQ', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashBeforeCase(ev);
    await expireLease(ev.eventId);

    const failing = {
      orchestrator: { orchestrateRecovery: async () => { const e = new Error('ML service timed out (test)'); e.code = 'ETIMEDOUT'; throw e; } },
    };
    const { worker } = sweeper({ deps: failing, settings: { maxAttempts: 3 } });
    const exhaustedBefore = metrics.eventLeaseExhaustedTotal.get({ consumer: 'recovery_pipeline', route: 'dlq' });

    const p1 = await worker.runOnce(); // claim #2 fails -> released, backoff 0
    assert.strictEqual(p1.results.find((r) => r.eventId === ev.eventId).resolution, 'error');
    assert.match((await ledger(ev.eventId)).last_error, /timed out/);
    const p2 = await worker.runOnce(); // claim #3 fails -> released
    assert.strictEqual(p2.results.find((r) => r.eventId === ev.eventId).resolution, 'error');
    const p3 = await worker.runOnce(); // 3 claims used: exhausted
    const r3 = p3.results.find((r) => r.eventId === ev.eventId);
    assert.strictEqual(r3.resolution, 'exhausted');
    assert.strictEqual(r3.route, 'dlq');
    assert.ok(r3.dlqEventId);

    const row = await ledger(ev.eventId);
    assert.strictEqual(row.status, 'dead_lettered');
    assert.strictEqual(row.result.reason, 'lease_recovery_exhausted');
    assert.strictEqual(row.result.dlqEventId, r3.dlqEventId);
    assert.strictEqual((await casesFor(ev.eventId)).length, 0);
    assert.strictEqual((await payState(tx.id)).attempt_count, 1, 'nothing was charged');
    assert.strictEqual((await auditTrail(tx.id, 'event_dead_lettered')).length, 1);
    assert.strictEqual(metrics.eventLeaseExhaustedTotal.get({ consumer: 'recovery_pipeline', route: 'dlq' }), exhaustedBefore + 1);
    assert.strictEqual((await worker.runOnce()).results.filter((r) => r.eventId === ev.eventId).length, 0, 'never swept again');
    const dup = await deliver(ev, { deps: recorder() });
    assert.strictEqual(dup.reason, 'dead_lettered');
  });

  it('maximum attempts after the case exists (outcome cannot be published): parked for reconciliation, never dead-lettered', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashAt(ev, 'outcome_checkpointed');
    await expireLease(ev.eventId);
    const brokenKafka = { publishOutcome: async () => { const e = new Error('Kafka broker unavailable (test)'); e.code = 'ECONNREFUSED'; throw e; } };
    const { worker } = sweeper({ deps: brokenKafka, settings: { maxAttempts: 2 } });

    assert.strictEqual((await worker.runOnce()).results.find((r) => r.eventId === ev.eventId).resolution, 'error');
    const final = (await worker.runOnce()).results.find((r) => r.eventId === ev.eventId);
    assert.strictEqual(final.route, 'reconciliation');
    assert.strictEqual((await ledger(ev.eventId)).status, 'reconciliation_required');
    assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT, 'no payment attempt, before or after parking');
  });

  it('tenant isolation: a merchant-scoped sweeper recovers only that merchant\'s events, each on its own data', async () => {
    const txA = await A.payment();
    const txB = await B.payment();
    const evA = paymentEvent(txA);
    const evB = paymentEvent(txB);
    await crashBeforeCase(evA);
    await crashBeforeCase(evB);
    await expireLease(evA.eventId);
    await expireLease(evB.eventId);
    assert.strictEqual((await ledger(evA.eventId)).merchant_id, A.merchant.id, 'tenant recorded while in flight');
    assert.strictEqual((await ledger(evB.eventId)).merchant_id, B.merchant.id);

    const onlyA = sweeper({ settings: { merchantId: A.merchant.id } });
    const passA = await onlyA.worker.runOnce();
    assert.ok(passA.results.some((r) => r.eventId === evA.eventId));
    assert.ok(passA.results.every((r) => r.merchantId === A.merchant.id), 'never touches another merchant');
    assert.strictEqual((await ledger(evB.eventId)).status, 'processing');

    const onlyB = sweeper({ settings: { merchantId: B.merchant.id } });
    await onlyB.worker.runOnce();
    for (const [ev, tx, m] of [[evA, txA, A], [evB, txB, B]]) {
      const row = await ledger(ev.eventId);
      assert.strictEqual(row.status, 'completed');
      assert.strictEqual(row.merchant_id, m.merchant.id);
      const [c] = await casesFor(ev.eventId);
      assert.strictEqual(c.transaction_id, tx.id);
      assert.strictEqual((await payState(tx.id)).attempt_count, NO_PAYMENT);
    }
  });

  it('a sweeper only sweeps its own topic (other environments sharing the database are never touched)', async () => {
    const tx = await A.payment();
    const ev = paymentEvent(tx);
    await crashBeforeCase(ev);
    await expireLease(ev.eventId);
    const other = sweeper({ settings: { topic: `${config.kafka.testTopicPrefix}other-${uniq()}` } });
    assert.strictEqual((await other.worker.runOnce()).claimed, 0);
    assert.strictEqual((await ledger(ev.eventId)).status, 'processing');
    await sweeper().worker.runOnce(); // tidy up: recover it on its own topic
    assert.strictEqual((await ledger(ev.eventId)).status, 'completed');
  });
});
