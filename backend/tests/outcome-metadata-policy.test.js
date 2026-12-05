/**
 * P2-3: an outcome reconciliation writes only approved keys into transactions.metadata.
 *
 * Non-recovered outcomes (failed, blocked, escalated, pending review, ...) used to merge the event's
 * free-form details into the transaction's metadata. Those details are never read back from the
 * transaction, and merged they could overwrite fields owned by trusted writers (the Razorpay webhook's
 * payment references and error, fraudFlag read by the policy guardrail), add prototype-related keys or
 * nested structures, and grow every write with the event. Now only the consumer's own bookkeeping keys
 * (from the validated envelope and the server clock) are written; a recovered outcome additionally
 * records the verified, persisted payment facts, unchanged.
 *
 * Runs against isolated test infrastructure only (throwaway merchants; no Razorpay call).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import * as outcomeConsumer from '../kafka/consumers/outcome.consumer.js';
import { PROVENANCE_FAILURE_TYPE } from '../kafka/consumers/payment-provenance.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { EVENT_TYPES, OUTCOME_TYPES } from '../kafka/schemas/events.schema.js';
import { config } from '../services/config/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { createAction } from '../db/queries/actions.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { withVerifiedPayment } from './helpers/payment-provenance-fixtures.js';

const { processOutcomeMessage, stopOutcomeConsumer } = outcomeConsumer;
const uniq = () => crypto.randomUUID().slice(0, 8);
const BOOKKEEPING_KEYS = ['lastOutcomeEventId', 'lastOutcomeType', 'lastReconciledAt', 'recoveredAmount'];

/** Metadata trusted writers put on a transaction (Razorpay webhook failure, ingestion, checkout). */
const TRUSTED_METADATA = Object.freeze({
  razorpayPaymentId: 'pay_trustedA1',
  razorpayOrderId: 'order_trustedA1',
  errorCode: 'BAD_REQUEST_ERROR',
  errorReason: 'payment_failed',
  webhookEventId: 'platform:evt_trustedA1',
  rawError: 'Payment failed at bank',
  fraudFlag: true,
  simulated: true,
  trigger: 'razorpay_test_checkout',
});

/** What RecoverIQ's own producers put in a failed outcome's details (orchestrator shape). */
const legitimateDetails = (originalEventId) => ({
  originalEventId,
  guardrailDecision: 'ALLOW',
  guardrailReason: 'Policy allowed the action',
  appliedRules: ['RULE_AMOUNT_LIMIT'],
  ruleId: 'RULE_AMOUNT_LIMIT',
  policyVersion: 'v1',
  agent1Recommendation: 'send_recovery_message',
  agent2ProposedAction: 'send_recovery_message',
  agentConfidence: 0.82,
  mlScore: 0.41,
  mlReasonCodes: ['bank_outage'],
  toolExecutionSuccess: false,
  toolOutput: { error: 'provider timeout' },
});

describe('P2-3: outcome reconciliation persists only approved transaction metadata', () => {
  let T;

  async function openCase({ metadata = { ...TRUSTED_METADATA }, decisionStatus = 'executed', toolName = 'send_recovery_message', txStatus = 'failed' } = {}) {
    const tx = await createTransaction({
      merchantId: T.merchant.id, customerId: T.customer.id, amount: 1799, currency: 'INR', paymentMethod: 'upi',
      status: txStatus, failureReason: 'bank_outage', attemptCount: 1, metadata,
    });
    const decision = await createDecision({
      transactionId: tx.id, recommendedAction: toolName, guardrailResult: 'ALLOW', status: decisionStatus, reasoning: 'P2-3 metadata test',
    });
    const action = await createAction({ decisionId: decision.id, toolName, toolParams: { transactionId: tx.id }, status: 'pending' });
    return { tx, decision, action };
  }

  const outcome = (c, { eventType, outcome: kind, toolName = 'send_recovery_message', details = {}, eventId = crypto.randomUUID() }) => ({
    eventId,
    eventType,
    occurredAt: new Date().toISOString(),
    transactionId: c.tx.id,
    caseId: c.decision.id,
    customerId: c.tx.customerId,
    outcome: kind,
    toolName,
    recoveredAmount: 0,
    currency: 'INR',
    details,
    version: 1,
  });

  const deliverRaw = (raw, offset = '0') => processOutcomeMessage({
    topic: config.kafka.recoveryOutcomesTopic,
    partition: 0,
    message: { value: Buffer.from(raw), offset },
    consumer: null,
    retryConfig: { jitter: false, maxRetries: 1 },
  });
  const deliver = (payload, offset) => deliverRaw(JSON.stringify(payload), offset);

  const txRow = async (id) => (await pool.query(
    'SELECT status, metadata, octet_length(metadata::text) AS size FROM transactions WHERE id = $1', [id]
  )).rows[0];
  /** Top-level keys as PostgreSQL stores them (independent of how JS parses '__proto__'). */
  const storedKeys = async (id) => (await pool.query(
    'SELECT jsonb_object_keys(metadata) AS k FROM transactions WHERE id = $1 ORDER BY 1', [id]
  )).rows.map((r) => r.k);
  const caseState = async (c) => ({
    tx: (await pool.query('SELECT status FROM transactions WHERE id = $1', [c.tx.id])).rows[0].status,
    decision: (await pool.query('SELECT status FROM decisions WHERE id = $1', [c.decision.id])).rows[0].status,
    action: (await pool.query('SELECT status FROM actions WHERE id = $1', [c.action.id])).rows[0].status,
  });
  const auditFor = async (txId, eventId) => (await pool.query(
    "SELECT * FROM messages WHERE transaction_id = $1 AND details->>'outcomeEventId' = $2", [txId, eventId]
  )).rows;

  /** Stored metadata is exactly the previous metadata plus the bookkeeping keys of this event. */
  async function assertOnlyBookkeepingWritten(c, previous, event, { recoveredAmount = previous.recoveredAmount || 0 } = {}) {
    const { metadata } = await txRow(c.tx.id);
    const expectedKeys = [...new Set([...Object.keys(previous), ...BOOKKEEPING_KEYS])].sort();
    assert.deepStrictEqual(await storedKeys(c.tx.id), expectedKeys, 'no key other than the bookkeeping keys was added');
    for (const [k, v] of Object.entries(previous)) {
      if (!BOOKKEEPING_KEYS.includes(k)) assert.deepStrictEqual(metadata[k], v, `trusted metadata ${k} unchanged`);
    }
    assert.strictEqual(metadata.lastOutcomeEventId, event.eventId);
    assert.strictEqual(metadata.lastOutcomeType, event.eventType);
    assert.ok(!Number.isNaN(Date.parse(metadata.lastReconciledAt)) && metadata.lastReconciledAt.endsWith('Z'), 'server ISO timestamp');
    assert.ok(Math.abs(Date.now() - Date.parse(metadata.lastReconciledAt)) < 60_000, 'reconciliation time, not an event-supplied one');
    assert.strictEqual(Number(metadata.recoveredAmount), Number(recoveredAmount));
    return metadata;
  }

  before(async () => {
    const merchant = await createTestMerchant('Metadata policy');
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Metadata ${uniq()}`, email: `meta.${uniq()}@example.com` });
    T = { merchant, customer };
  });

  after(async () => {
    await stopOutcomeConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('1. a legitimate failed outcome still reconciles and records its bookkeeping metadata (details stay in the audit only)', async () => {
    const c = await openCase();
    const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: legitimateDetails(crypto.randomUUID()) });
    const res = await deliver(event);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.deepStrictEqual(await caseState(c), { tx: 'failed', decision: 'executed', action: 'failed' });

    const metadata = await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
    for (const k of Object.keys(legitimateDetails('x'))) assert.strictEqual(metadata[k], undefined, `event detail ${k} not merged into the transaction`);

    // The audit trail still records what the outcome reported (unchanged behaviour).
    const [audit] = await auditFor(c.tx.id, event.eventId);
    assert.strictEqual(audit.event_taken, 'recovery_attempt_failed');
    assert.deepStrictEqual(audit.details.details, event.details);
  });

  it('2. arbitrary forged metadata in an outcome is not persisted on the transaction', async () => {
    const c = await openCase();
    const event = outcome(c, {
      eventType: EVENT_TYPES.RECOVERY_ESCALATED,
      outcome: OUTCOME_TYPES.ESCALATED,
      toolName: 'escalate_to_human',
      details: {
        attackerKey: 'owned',
        recoveredVia: 'razorpay_checkout',
        checkoutPaid: true,
        isAdmin: true,
        merchantId: crypto.randomUUID(),
        status: 'recovered',
        amount: 1,
        currency: 'USD',
      },
    });
    const res = await deliver(event);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    const metadata = await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
    for (const k of Object.keys(event.details)) assert.strictEqual(metadata[k], undefined, `forged ${k} not persisted`);
  });

  it('3. event details cannot overwrite trusted transaction metadata or the bookkeeping keys', async () => {
    const c = await openCase({ metadata: { ...TRUSTED_METADATA, recoveredAmount: 0 } });
    const event = outcome(c, {
      eventType: EVENT_TYPES.RECOVERY_FAILED,
      outcome: OUTCOME_TYPES.FAILED,
      details: {
        razorpayPaymentId: 'pay_forged',
        razorpayOrderId: 'order_forged',
        errorCode: 'NONE',
        webhookEventId: 'platform:evt_forged',
        fraudFlag: false, // would lift the fraud guardrail (policy.rules.js, GenAI agents) if merged
        simulated: false,
        recoveredAmount: 99999,
        lastOutcomeEventId: crypto.randomUUID(),
        lastOutcomeType: 'recovery.completed',
        lastReconciledAt: '1970-01-01T00:00:00.000Z',
      },
    });
    const res = await deliver(event);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    const metadata = await assertOnlyBookkeepingWritten(c, { ...TRUSTED_METADATA, recoveredAmount: 0 }, event, { recoveredAmount: 0 });
    assert.strictEqual(metadata.fraudFlag, true, 'fraud flag still set');
    assert.strictEqual(metadata.razorpayPaymentId, TRUSTED_METADATA.razorpayPaymentId);
    assert.strictEqual(metadata.razorpayOrderId, TRUSTED_METADATA.razorpayOrderId);
    assert.strictEqual(metadata.webhookEventId, TRUSTED_METADATA.webhookEventId);
    assert.strictEqual(Number(metadata.recoveredAmount), 0, 'no revenue from event details');
    assert.notStrictEqual(metadata.lastReconciledAt, '1970-01-01T00:00:00.000Z');
  });

  it('4. prototype-related keys and nested structures in details are ignored (and nothing is polluted)', async () => {
    const c = await openCase();
    const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.BLOCKED });
    // Raw JSON, so '__proto__' arrives as a real key exactly as a hostile publisher would send it.
    const raw = JSON.stringify(event).replace(
      '"details":{}',
      '"details":{"__proto__":{"polluted":"yes","fraudFlag":false},"constructor":{"prototype":{"polluted2":"yes"}},'
        + '"prototype":{"polluted3":"yes"},"nested":{"a":{"b":{"c":{"d":{"e":"deep"}}}}},"list":[{"x":1},{"y":[2,3]}]}',
    );
    assert.ok(raw.includes('"__proto__"'), 'payload carries a __proto__ key');
    const res = await deliverRaw(raw);
    assert.strictEqual(res.success, true, JSON.stringify(res));

    const keys = await storedKeys(c.tx.id);
    for (const k of ['__proto__', 'constructor', 'prototype', 'nested', 'list', 'polluted', 'polluted2', 'polluted3']) {
      assert.ok(!keys.includes(k), `${k} not stored`);
    }
    await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
    assert.strictEqual(({}).polluted, undefined, 'Object.prototype not polluted');
    assert.strictEqual(({}).polluted2, undefined);
    assert.strictEqual(Object.prototype.fraudFlag, undefined);
    assert.strictEqual((await txRow(c.tx.id)).metadata.fraudFlag, true);
  });

  it('5. a large details payload does not grow the transaction metadata write', async () => {
    const c = await openCase();
    const before = await txRow(c.tx.id);
    const huge = { blob: 'x'.repeat(256 * 1024) };
    for (let i = 0; i < 2000; i += 1) huge[`k${i}`] = { v: 'y'.repeat(32) };
    const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: huge });
    const res = await deliver(event);
    assert.strictEqual(res.success, true, JSON.stringify(res));

    const after = await txRow(c.tx.id);
    const growth = Number(after.size) - Number(before.size);
    assert.ok(growth > 0 && growth < 300, `metadata grew by ${growth} bytes (bounded bookkeeping only)`);
    await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
  });

  describe('6. failed, blocked, escalated and pending outcomes keep their lifecycle behaviour', () => {
    const cases = [
      { name: 'failed', eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, toolName: 'send_recovery_message', expect: { tx: 'failed', decision: 'executed', action: 'failed' }, eventTaken: 'recovery_attempt_failed' },
      { name: 'blocked', eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.BLOCKED, toolName: 'send_recovery_message', expect: { tx: 'failed', decision: 'blocked', action: 'skipped' }, eventTaken: 'blocked' },
      { name: 'escalated', eventType: EVENT_TYPES.RECOVERY_ESCALATED, outcome: OUTCOME_TYPES.ESCALATED, toolName: 'escalate_to_human', expect: { tx: 'escalated', decision: 'executed', action: 'success' }, eventTaken: 'escalated' },
      { name: 'pending review', eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.PENDING_REVIEW, toolName: 'send_recovery_message', decisionStatus: 'pending_review', expect: { tx: 'failed', decision: 'pending_review', action: 'skipped' }, eventTaken: 'review_queued' },
      { name: 'awaiting customer', eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.AWAITING_CUSTOMER, toolName: 'send_recovery_message', expect: { tx: 'failed', decision: 'executed', action: 'success' }, eventTaken: 'recovery_link_sent' },
      { name: 'scheduled', eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.SCHEDULED, toolName: 'schedule_retry', expect: { tx: 'failed', decision: 'executed', action: 'success' }, eventTaken: 'retry_scheduled' },
      { name: 'closed', eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.CLOSED, toolName: 'log_outcome', expect: { tx: 'abandoned', decision: 'executed', action: 'success' }, eventTaken: 'recovery_failed' },
    ];
    for (const k of cases) {
      it(`${k.name}: statuses, action result and audit as before; metadata only gains bookkeeping keys`, async () => {
        const c = await openCase({ decisionStatus: k.decisionStatus || 'executed', toolName: k.toolName });
        const event = outcome(c, { eventType: k.eventType, outcome: k.outcome, toolName: k.toolName, details: { ...legitimateDetails(crypto.randomUUID()), injected: { fraudFlag: false } } });
        const res = await deliver(event);
        assert.strictEqual(res.success, true, JSON.stringify(res));
        assert.deepStrictEqual(await caseState(c), k.expect);
        assert.deepStrictEqual(res.newState, { transactionStatus: k.expect.tx, decisionStatus: k.expect.decision, actionStatus: k.expect.action });

        const [audit] = await auditFor(c.tx.id, event.eventId);
        assert.strictEqual(audit.event_taken, k.eventTaken);
        assert.strictEqual(audit.details.toolName, k.toolName);
        assert.deepStrictEqual(audit.details.details, event.details, 'audit records the reported details as before');

        const action = (await pool.query('SELECT result FROM actions WHERE id = $1', [c.action.id])).rows[0];
        assert.strictEqual(action.result.outcome, k.outcome);
        assert.strictEqual(action.result.outcomeEventId, event.eventId);
        assert.strictEqual(action.result.error, 'provider timeout', 'tool output still recorded on the action (unchanged)');

        await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
      });
    }

    it('a late failure never reverts a recovered payment, and keeps its recovered amount', async () => {
      const c = await openCase({ txStatus: 'recovered', metadata: { ...TRUSTED_METADATA, recoveredAmount: 1799, recoveredVia: 'razorpay_checkout' } });
      const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: { recoveredAmount: 0, recoveredVia: 'forged' } });
      const res = await deliver(event);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual((await caseState(c)).tx, 'recovered');
      const metadata = await assertOnlyBookkeepingWritten(c, { ...TRUSTED_METADATA, recoveredAmount: 1799, recoveredVia: 'razorpay_checkout' }, event, { recoveredAmount: 1799 });
      assert.strictEqual(metadata.recoveredVia, 'razorpay_checkout');
    });
  });

  describe('7. recovered outcomes still require verified Razorpay provenance', () => {
    it('an unverified recovered outcome carrying metadata is rejected and changes nothing', async () => {
      const c = await openCase({ toolName: 'send_recovery_message' });
      const before = await txRow(c.tx.id);
      const event = outcome(c, {
        eventType: EVENT_TYPES.RECOVERY_COMPLETED,
        outcome: OUTCOME_TYPES.RECOVERED,
        details: { razorpayOrderId: 'order_doesnotexist', razorpayPaymentId: 'pay_doesnotexist', fraudFlag: false, attackerKey: 'owned' },
      });
      event.recoveredAmount = 1799;
      const res = await deliver(event);
      assert.strictEqual(res.success, false, JSON.stringify(res));
      assert.strictEqual(res.rejected, true);
      assert.strictEqual(res.failureType, PROVENANCE_FAILURE_TYPE);
      const after = await txRow(c.tx.id);
      assert.strictEqual(after.status, 'failed');
      assert.deepStrictEqual(after.metadata, before.metadata, 'metadata untouched');
    });

    it('a verified recovered outcome records only the verified payment facts, not its other details', async () => {
      const tx = await createTransaction({
        merchantId: T.merchant.id, customerId: T.customer.id, amount: 2350, currency: 'INR', paymentMethod: 'upi',
        status: 'failed', failureReason: 'bank_outage', attemptCount: 1, metadata: { fraudFlag: true, simulated: true },
      });
      const decision = await createDecision({
        transactionId: tx.id, recommendedAction: 'send_recovery_message', guardrailResult: 'ALLOW', status: 'executed', reasoning: 'P2-3 recovered',
      });
      const action = await createAction({ decisionId: decision.id, toolName: 'send_recovery_message', toolParams: {}, status: 'success' });
      const c = { tx, decision, action };
      const event = await withVerifiedPayment(outcome(c, {
        eventType: EVENT_TYPES.RECOVERY_COMPLETED,
        outcome: OUTCOME_TYPES.RECOVERED,
        details: { fraudFlag: false, attackerKey: 'owned', nested: { a: { b: 1 } } },
      }));
      const res = await deliver(event);
      assert.strictEqual(res.success, true, JSON.stringify(res));

      const { status, metadata } = await txRow(tx.id);
      assert.strictEqual(status, 'recovered');
      const { rows: [order] } = await pool.query('SELECT * FROM razorpay_orders WHERE transaction_id = $1', [tx.id]);
      assert.deepStrictEqual(await storedKeys(tx.id), [
        ...outcomeConsumer.VERIFIED_PAYMENT_METADATA_KEYS, ...BOOKKEEPING_KEYS, 'fraudFlag', 'simulated',
      ].sort());
      assert.strictEqual(metadata.razorpayOrderId, order.razorpay_order_id);
      assert.strictEqual(metadata.razorpayPaymentId, order.razorpay_payment_id);
      assert.strictEqual(metadata.amount, 2350);
      assert.strictEqual(metadata.currency, 'INR');
      assert.strictEqual(metadata.source, 'razorpay_webhook');
      assert.strictEqual(Number(metadata.recoveredAmount), 2350);
      assert.strictEqual(metadata.fraudFlag, true);
      assert.strictEqual(metadata.attackerKey, undefined);
      assert.strictEqual(metadata.nested, undefined);
    });
  });

  describe('8. idempotency and replay protections are unchanged', () => {
    it('a redelivered eventId is skipped and does not rewrite the metadata', async () => {
      const c = await openCase();
      const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: legitimateDetails(crypto.randomUUID()) });
      assert.strictEqual((await deliver(event)).success, true);
      const first = await txRow(c.tx.id);

      const again = await deliver({ ...event, details: { attackerKey: 'second delivery' } }, '1');
      assert.strictEqual(again.skipped, true, JSON.stringify(again));
      assert.strictEqual(again.reason, 'duplicate_event_id');
      assert.deepStrictEqual((await txRow(c.tx.id)).metadata, first.metadata, 'metadata unchanged by the duplicate');
      assert.strictEqual((await auditFor(c.tx.id, event.eventId)).length, 1, 'audited once');
    });

    it('concurrent deliveries of one eventId apply it once', async () => {
      const c = await openCase();
      const event = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: { attackerKey: 'x' } });
      const results = await Promise.all([0, 1, 2, 3].map((i) => deliver(event, String(i))));
      assert.strictEqual(results.filter((r) => r.success && !r.skipped).length, 1, JSON.stringify(results));
      assert.strictEqual((await auditFor(c.tx.id, event.eventId)).length, 1);
      await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, event);
    });

    it('a later outcome with a new eventId updates the bookkeeping deterministically', async () => {
      const c = await openCase();
      const first = outcome(c, { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, details: { a: 1 } });
      const second = outcome(c, { eventType: EVENT_TYPES.RECOVERY_ESCALATED, outcome: OUTCOME_TYPES.ESCALATED, toolName: 'send_recovery_message', details: { b: 2 } });
      assert.strictEqual((await deliver(first)).success, true);
      assert.strictEqual((await deliver(second)).success, true);
      await assertOnlyBookkeepingWritten(c, TRUSTED_METADATA, second);
    });
  });

  describe('buildOutcomeMetadataPatch (pure policy)', () => {
    const event = { eventId: crypto.randomUUID(), eventType: EVENT_TYPES.RECOVERY_FAILED, details: { fraudFlag: false, toolOutput: { a: 1 } } };

    it('writes exactly the bookkeeping keys for a non-recovered outcome, ignoring details', () => {
      const patch = outcomeConsumer.buildOutcomeMetadataPatch({ event, existingMetadata: { recoveredAmount: 12, fraudFlag: true }, reconciledAt: '2026-01-01T00:00:00.000Z' });
      assert.deepStrictEqual(patch, {
        recoveredAmount: 12, lastOutcomeEventId: event.eventId, lastOutcomeType: event.eventType, lastReconciledAt: '2026-01-01T00:00:00.000Z',
      });
      assert.deepStrictEqual(Object.keys(patch).sort(), [...outcomeConsumer.OUTCOME_METADATA_KEYS].sort());
    });

    it('is deterministic and does not read an event-supplied __proto__', () => {
      const hostile = JSON.parse(`{"eventId":"${event.eventId}","eventType":"recovery.failed","details":{"__proto__":{"x":1}},"__proto__":{"y":2}}`);
      const args = { event: hostile, existingMetadata: null, reconciledAt: '2026-01-01T00:00:00.000Z' };
      const a = outcomeConsumer.buildOutcomeMetadataPatch(args);
      assert.deepStrictEqual(a, outcomeConsumer.buildOutcomeMetadataPatch(args));
      assert.strictEqual(Object.getPrototypeOf(a), Object.prototype);
      assert.deepStrictEqual(Object.keys(a).sort(), [...outcomeConsumer.OUTCOME_METADATA_KEYS].sort());
      assert.strictEqual(a.recoveredAmount, 0);
    });

    it('a recovered outcome adds only the verified payment facts', () => {
      const verified = { source: 'razorpay_webhook', webhookEvent: 'payment.captured', webhookEventId: 'e', razorpayOrderId: 'o', razorpayPaymentId: 'p', amount: 5, currency: 'INR', extra: 'dropped' };
      const patch = outcomeConsumer.buildOutcomeMetadataPatch({ event, existingMetadata: {}, verifiedPaymentDetails: verified, recoveredAmount: 5, reconciledAt: 't' });
      assert.deepStrictEqual(Object.keys(patch).sort(), [...outcomeConsumer.VERIFIED_PAYMENT_METADATA_KEYS, ...outcomeConsumer.OUTCOME_METADATA_KEYS].sort());
      assert.strictEqual(patch.extra, undefined);
      assert.strictEqual(patch.recoveredAmount, 5);
    });
  });
});
