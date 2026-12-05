/**
 * P0 payment safety: a 'recovered' outcome is reconciled only when it matches an authentic,
 * already-verified Razorpay Checkout payment persisted in PostgreSQL (kafka/consumers/payment-provenance.js).
 *
 * Fake outcomes (e.g. from the removed mock attempt_recovery path), DLQ replays of them, and outcomes
 * whose order, payment id, amount, currency, case or merchant do not match the persisted, row-locked
 * order are rejected: nothing changes, the rejection is dead-lettered and audited, and a redelivery
 * never loops. Genuine outcomes come from real webhook processing or from rows seeded exactly as the
 * webhook writes them (tests/helpers/payment-provenance-fixtures.js); the guard is never bypassed.
 *
 * Runs against isolated test infrastructure only (throwaway merchants; no Razorpay call: the webhook
 * processing below is the post-signature function, fed a payload, with Kafka publishing captured).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { processOutcomeMessage, stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { evaluateRecoveredProvenance, PROVENANCE_FAILURE_TYPE } from '../kafka/consumers/payment-provenance.js';
import { replayDlqEvent } from '../kafka/replay.service.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { EVENT_TYPES, OUTCOME_TYPES, DLQ_FAILURE_TYPES } from '../kafka/schemas/events.schema.js';
import { config } from '../services/config/index.js';
import { processRazorpayWebhook, __setPublishersForTests, stableUuid } from '../services/payments/razorpay-payments.service.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { createAction } from '../db/queries/actions.queries.js';
import { CONSUMERS, getProcessedEvent } from '../db/queries/processed-events.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { seedVerifiedPayment, withVerifiedPayment } from './helpers/payment-provenance-fixtures.js';
import { ReviewService } from '../services/review/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { RULE_IDS } from '../services/policy/index.js';
import { executeTool } from '../services/tools/index.js';
import { isRetrySchedulerEnabled } from '../services/config/index.js';

const uniq = () => crypto.randomUUID().slice(0, 8);

describe('Recovered outcomes require verified Razorpay payment provenance', () => {
  let A;
  let B;

  async function seedMerchant(label) {
    const merchant = await createTestMerchant(`Provenance ${label}`);
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Provenance ${label} ${uniq()}`, email: `prov.${label}.${uniq()}@example.com` });
    return { merchant, customer };
  }

  /** A failed payment with one executed attempt_recovery case and its (pending) action. */
  async function openPayment(t, { amount = 2499, currency = 'INR', status = 'failed' } = {}) {
    const tx = await createTransaction({
      merchantId: t.merchant.id, customerId: t.customer.id, amount, currency, paymentMethod: 'upi', status, failureReason: 'bank_outage', attemptCount: 1,
    });
    const decision = await createDecision({
      transactionId: tx.id, recommendedAction: 'attempt_recovery', guardrailResult: 'ALLOW', status: 'executed', reasoning: 'Provenance test case',
    });
    const action = await createAction({ decisionId: decision.id, toolName: 'attempt_recovery', toolParams: { transactionId: tx.id }, status: 'pending' });
    return { tx, decision, action };
  }

  const recoveredEvent = (tx, decision, extra = {}) => ({
    eventId: crypto.randomUUID(),
    eventType: EVENT_TYPES.RECOVERY_COMPLETED,
    occurredAt: new Date().toISOString(),
    transactionId: tx.id,
    caseId: decision.id,
    customerId: tx.customerId,
    outcome: OUTCOME_TYPES.RECOVERED,
    toolName: 'attempt_recovery', // genuine Checkout outcomes may carry this too: never a rejection rule
    recoveredAmount: Number(tx.amount),
    currency: tx.currency,
    version: 1,
    ...extra,
  });

  function recordingConsumer() {
    const commits = [];
    return { commits, commitOffsets: async (offsets) => { commits.push(...offsets); } };
  }
  const deliver = (payload, { consumer = null, offset = '0' } = {}) => processOutcomeMessage({
    topic: config.kafka.recoveryOutcomesTopic,
    partition: 0,
    message: { value: Buffer.from(JSON.stringify(payload)), offset },
    consumer,
    retryConfig: { jitter: false, maxRetries: 1 },
  });

  const state = async ({ tx, decision, action }) => {
    const t = (await pool.query('SELECT status, metadata FROM transactions WHERE id = $1', [tx.id])).rows[0];
    const d = (await pool.query('SELECT status, final_action FROM decisions WHERE id = $1', [decision.id])).rows[0];
    const a = action ? (await pool.query('SELECT status FROM actions WHERE id = $1', [action.id])).rows[0] : null;
    return { tx: t.status, recoveredAmount: t.metadata?.recoveredAmount ?? null, decision: d.status, finalAction: d.final_action, action: a?.status ?? null };
  };
  const audits = async (txId, type) => (await pool.query(
    'SELECT * FROM messages WHERE transaction_id = $1 AND event_taken = $2 ORDER BY created_at', [txId, type]
  )).rows;

  /** Rejected, nothing changed, dead-lettered with the reason, audited, offset committed. */
  async function assertRejected(res, payment, before, expectedCheck, { consumer } = {}) {
    assert.strictEqual(res.success, false, JSON.stringify(res));
    assert.strictEqual(res.rejected, true);
    assert.strictEqual(res.routedToDlq, true);
    assert.strictEqual(res.failureType, PROVENANCE_FAILURE_TYPE);
    assert.ok(res.dlqEventId);
    if (expectedCheck) assert.ok(res.failedChecks.includes(expectedCheck), `${expectedCheck} in ${res.failedChecks}`);
    assert.match(res.reason, /no matching verified Razorpay payment/);

    assert.deepStrictEqual(await state(payment), before, 'payment, revenue, case and action unchanged');

    const ledger = await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, res.eventId);
    assert.strictEqual(ledger.status, 'dead_lettered');
    assert.strictEqual(ledger.result.failureType, PROVENANCE_FAILURE_TYPE);
    assert.deepStrictEqual(ledger.result.rejection.failedChecks, res.failedChecks);

    const audit = (await audits(payment.tx.id, 'recovery_outcome_rejected')).find((m) => m.details.outcomeEventId === res.eventId);
    assert.ok(audit, 'rejection audited');
    assert.deepStrictEqual(audit.details.failedChecks, res.failedChecks);
    assert.strictEqual(audit.details.transactionStatusChanged, false);
    assert.strictEqual(audit.details.dlqEventId, res.dlqEventId);
    assert.ok(!(await audits(payment.tx.id, 'resolved')).some((m) => m.details?.outcomeEventId === res.eventId), 'never audited as resolved');

    if (consumer) assert.deepStrictEqual(consumer.commits.map((c) => c.offset), ['1'], 'offset committed once, after the DLQ write');
  }

  before(async () => {
    A = await seedMerchant('A');
    B = await seedMerchant('B');
  });

  after(async () => {
    __setPublishersForTests({});
    await stopOutcomeConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('a recovered event without any Razorpay order provenance is rejected, dead-lettered once, and never loops', async () => {
    const p = await openPayment(A);
    const before = await state(p);
    const consumer = recordingConsumer();
    const ev = recoveredEvent(p.tx, p.decision);
    const res = await deliver(ev, { consumer });
    await assertRejected(res, p, before, 'payment_reference_missing', { consumer });
    assert.ok(DLQ_FAILURE_TYPES.includes(PROVENANCE_FAILURE_TYPE));

    // Kafka redelivers the same event (e.g. after a restart): checked again, still rejected, and
    // recognised as the same rejection: no new DLQ record or audit entry, offset committed.
    const redeliveryConsumer = recordingConsumer();
    const again = await deliver(ev, { consumer: redeliveryConsumer });
    assert.strictEqual(again.rejected, true);
    assert.strictEqual(again.duplicateRejection, true);
    assert.strictEqual(again.routedToDlq, false);
    assert.strictEqual(again.dlqEventId, res.dlqEventId);
    assert.deepStrictEqual(redeliveryConsumer.commits.map((c) => c.offset), ['1']);
    assert.strictEqual((await audits(p.tx.id, 'recovery_outcome_rejected')).length, 1);
    assert.deepStrictEqual(await state(p), before);
  });

  it('a historical fake recovered outcome (removed mock attempt_recovery) cannot change a failed or an abandoned payment', async () => {
    for (const status of ['failed', 'abandoned']) {
      const p = await openPayment(A, { status });
      const before = await state(p);
      // The shape the removed mock path published: "captured" with no gateway reference at all.
      const fake = recoveredEvent(p.tx, p.decision, {
        details: {
          toolOutput: { success: true, status: 'recovered', message: 'Simulated Razorpay retry: Payment captured successfully', gatewayResponse: { code: 'PAYMENT_CAPTURED', retryAttempt: 1 } },
          guardrailDecision: 'ALLOW',
        },
      });
      await assertRejected(await deliver(fake), p, before, 'payment_reference_missing');
      assert.strictEqual(before.tx, status);
    }
  });

  it('a DLQ replay of a fake recovered outcome is still rejected (new event identity, same rule)', async () => {
    const p = await openPayment(A);
    const before = await state(p);
    const fake = recoveredEvent(p.tx, p.decision, { details: { razorpayOrderId: `order_fake${uniq()}`, razorpayPaymentId: `pay_fake${uniq()}` } });
    const first = await deliver(fake);
    await assertRejected(first, p, before, 'order_not_found');

    // The operator replay path builds the replay event (new eventId, isReplay, lineage); the consumer
    // then receives exactly that payload.
    const replay = await replayDlqEvent(first.dlqEventId, { replayedBy: 'provenance-test', dryRun: true });
    assert.strictEqual(replay.replayedPayload.isReplay, true);
    assert.notStrictEqual(replay.replayedPayload.eventId, fake.eventId);
    const replayed = await deliver(replay.replayedPayload);
    await assertRejected(replayed, p, before, 'order_not_found');
    const audit = (await audits(p.tx.id, 'recovery_outcome_rejected')).find((m) => m.details.outcomeEventId === replayed.eventId);
    assert.strictEqual(audit.details.isReplay, true);
    assert.strictEqual(audit.details.originalEventId, fake.eventId);
    assert.strictEqual(audit.details.replayedFromDlqId, first.dlqEventId);

    // Even a forced replay goes through the same check.
    const forced = await replayDlqEvent(replayed.dlqEventId, { replayedBy: 'provenance-test', dryRun: true, force: true });
    await assertRejected(await deliver(forced.replayedPayload), p, before, 'order_not_found');
  });

  it('a paid order with matching payment id, amount, currency and verified webhook is reconciled', async () => {
    const p = await openPayment(A, { amount: 1999 });
    const ev = await withVerifiedPayment(recoveredEvent(p.tx, p.decision));
    const res = await deliver(ev);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    // The case's attempt_recovery action never ran (pending): a Checkout payment is not its result, so it is not marked successful.
    assert.deepStrictEqual(await state(p), { tx: 'recovered', recoveredAmount: 1999, decision: 'executed', finalAction: 'attempt_recovery', action: 'pending' });
    const resolved = (await audits(p.tx.id, 'resolved')).find((m) => m.details.outcomeEventId === ev.eventId);
    assert.strictEqual(resolved.details.paymentProvenance.verified, true);
    assert.strictEqual(resolved.details.paymentProvenance.razorpayPaymentId, ev.details.razorpayPaymentId);
    assert.strictEqual(resolved.details.paymentProvenance.amountMinor, 199900);
  });

  it('wrong transaction/order mapping and a case from another payment are rejected', async () => {
    const paid = await openPayment(A, { amount: 2499 });
    const genuine = await withVerifiedPayment(recoveredEvent(paid.tx, paid.decision));

    // Another payment of the same amount claims the first payment's order.
    const other = await openPayment(A, { amount: 2499 });
    const otherBefore = await state(other);
    const stolen = recoveredEvent(other.tx, other.decision, { details: genuine.details });
    await assertRejected(await deliver(stolen), other, otherBefore, 'order_transaction_mismatch');

    // The genuine payment, but reconciled onto a case that belongs to another payment.
    const paidBefore = await state(paid);
    const wrongCase = { ...genuine, eventId: crypto.randomUUID(), caseId: other.decision.id };
    const res = await deliver(wrongCase);
    assert.ok(res.failedChecks.includes('case_transaction_mismatch'), JSON.stringify(res.failedChecks));
    assert.deepStrictEqual(await state(paid), paidBefore);
    assert.strictEqual((await state(other)).decision, otherBefore.decision);
  });

  it('a wrong payment id is rejected', async () => {
    const p = await openPayment(A);
    const before = await state(p);
    const genuine = await withVerifiedPayment(recoveredEvent(p.tx, p.decision));
    const tampered = { ...genuine, details: { ...genuine.details, razorpayPaymentId: `pay_other${uniq()}` } };
    await assertRejected(await deliver(tampered), p, before, 'payment_id_mismatch');
  });

  it('a wrong amount or currency (in the event or in the persisted rows) is rejected', async () => {
    const p = await openPayment(A, { amount: 3000 });
    const before = await state(p);
    const genuine = await withVerifiedPayment(recoveredEvent(p.tx, p.decision));
    const withExtra = (extra) => ({ ...genuine, eventId: crypto.randomUUID(), ...extra });

    await assertRejected(await deliver(withExtra({ recoveredAmount: 30000 })), p, before, 'amount_mismatch');
    await assertRejected(await deliver(withExtra({ details: { ...genuine.details, amount: 1 } })), p, before, 'amount_mismatch');
    await assertRejected(await deliver(withExtra({ currency: 'USD' })), p, before, 'currency_mismatch');
    await assertRejected(await deliver(withExtra({ details: { ...genuine.details, currency: 'USD' } })), p, before, 'currency_mismatch');

    // The persisted order itself disagrees with the payment (e.g. the payment was edited after the order).
    const usd = await openPayment(A, { amount: 3000, currency: 'USD' });
    const usdBefore = await state(usd);
    const seeded = await seedVerifiedPayment(usd.tx.id);
    await pool.query('UPDATE transactions SET amount = 3100 WHERE id = $1', [usd.tx.id]);
    const ev = recoveredEvent(usd.tx, usd.decision, { recoveredAmount: 3000, currency: 'USD', details: seeded.details });
    const res = await deliver(ev);
    assert.ok(res.failedChecks.includes('amount_mismatch'));
    assert.strictEqual((await state(usd)).tx, usdBefore.tx);
  });

  it('cross-merchant order provenance is rejected', async () => {
    const p = await openPayment(A, { amount: 1500 });
    const before = await state(p);
    // An order (and webhook record) owned by merchant B, pointing at merchant A's payment.
    const suffix = uniq() + uniq();
    await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, purpose, amount, currency, status, razorpay_payment_id, paid_at)
       VALUES ($1, $2, $3, $4, 'recovery', 150000, 'INR', 'paid', $5, now())`,
      [crypto.randomUUID(), `order_x${suffix}`, B.merchant.id, p.tx.id, `pay_x${suffix}`]
    );
    await pool.query(
      `INSERT INTO razorpay_webhook_events (event_id, event, merchant_id, razorpay_order_id, razorpay_payment_id, result)
       VALUES ($1, 'payment.captured', $2, $3, $4, 'recovered')`,
      [`${B.merchant.id}:evt_x${suffix}`, B.merchant.id, `order_x${suffix}`, `pay_x${suffix}`]
    );
    const ev = recoveredEvent(p.tx, p.decision, { details: { razorpayOrderId: `order_x${suffix}`, razorpayPaymentId: `pay_x${suffix}` } });
    await assertRejected(await deliver(ev), p, before, 'merchant_mismatch');
  });

  it('an order that is not paid, or has no verified webhook delivery, is rejected', async () => {
    const p = await openPayment(A, { amount: 1200 });
    const before = await state(p);
    const suffix = uniq() + uniq();
    const orderId = `order_u${suffix}`;
    const paymentId = `pay_u${suffix}`;
    await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, purpose, amount, currency, status, razorpay_payment_id)
       VALUES ($1, $2, $3, $4, 'recovery', 120000, 'INR', 'created', $5)`,
      [crypto.randomUUID(), orderId, A.merchant.id, p.tx.id, paymentId]
    );
    const ev = recoveredEvent(p.tx, p.decision, { details: { razorpayOrderId: orderId, razorpayPaymentId: paymentId } });
    const res = await deliver(ev);
    await assertRejected(res, p, before, 'order_not_paid');
    assert.ok(res.failedChecks.includes('no_verified_webhook'));

    // Paid in the table but never confirmed by a webhook delivery: still rejected.
    await pool.query("UPDATE razorpay_orders SET status = 'paid', paid_at = now() WHERE razorpay_order_id = $1", [orderId]);
    const res2 = await deliver({ ...ev, eventId: crypto.randomUUID() });
    assert.deepStrictEqual(res2.failedChecks, ['no_verified_webhook']);
    assert.deepStrictEqual(await state(p), before);
  });

  it('a fake recovered outcome on an already recovered payment is rejected and never counted twice', async () => {
    const p = await openPayment(A, { amount: 800 });
    assert.strictEqual((await deliver(await withVerifiedPayment(recoveredEvent(p.tx, p.decision)))).success, true);
    const settled = await state(p);
    const second = await createDecision({ transactionId: p.tx.id, recommendedAction: 'attempt_recovery', guardrailResult: 'ALLOW', status: 'blocked', reasoning: 'Sibling' });
    const fake = recoveredEvent(p.tx, second, { recoveredAmount: 800 });
    const res = await deliver(fake);
    assert.strictEqual(res.rejected, true);
    assert.deepStrictEqual(await state(p), settled);
    assert.strictEqual((await pool.query('SELECT status FROM decisions WHERE id = $1', [second.id])).rows[0].status, 'blocked');
  });

  it('duplicate legitimate outcomes stay idempotent (applied and counted once)', async () => {
    const p = await openPayment(A, { amount: 650 });
    const ev = await withVerifiedPayment(recoveredEvent(p.tx, p.decision));
    const results = [await deliver(ev), ...(await Promise.all([deliver(ev), deliver(ev)])), await deliver(ev)];
    assert.strictEqual(results.filter((r) => r.success && !r.skipped).length, 1);
    assert.ok(results.slice(1).every((r) => r.skipped === true));
    assert.strictEqual((await audits(p.tx.id, 'resolved')).filter((m) => m.details.outcomeEventId === ev.eventId).length, 1);
    assert.strictEqual((await state(p)).tx, 'recovered');
  });

  it('end to end: real webhook processing publishes an outcome the consumer verifies and applies; a redelivery stays idempotent', async () => {
    const p = await openPayment(A, { amount: 1750 });
    const suffix = uniq() + uniq();
    const orderId = `order_e2e${suffix}`;
    const paymentId = `pay_e2e${suffix}`;
    // The order exactly as createRecoveryOrder records it (amount from the server-side transaction).
    await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, decision_id, purpose, amount, currency)
       VALUES ($1, $2, $3, $4, $5, 'recovery', 175000, 'INR')`,
      [crypto.randomUUID(), orderId, A.merchant.id, p.tx.id, p.decision.id]
    );
    const published = [];
    __setPublishersForTests({ outcome: async (payload) => { published.push(payload); } });
    try {
      // The post-signature webhook handler (the HMAC check happens in the controller, tested in webhook-security).
      const body = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: paymentId, order_id: orderId, status: 'captured', amount: 175000, currency: 'INR', method: 'upi', notes: { recoveriq_transaction_id: p.tx.id } } } },
      };
      const webhook = await processRazorpayWebhook({ body, eventId: `evt_e2e${suffix}`, scopeMerchantId: null });
      assert.strictEqual(webhook.result, 'recovered');
      assert.strictEqual(published.length, 1);
    } finally {
      __setPublishersForTests({});
    }

    const outcomeEvent = published[0];
    assert.strictEqual(outcomeEvent.toolName, 'attempt_recovery', 'a genuine outcome may carry this tool name');
    const res = await deliver(outcomeEvent);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    const after = await state(p);
    assert.strictEqual(after.tx, 'recovered');
    assert.strictEqual(after.decision, 'executed');
    // The case's attempt_recovery action never ran (pending): a Checkout payment is not its result, so it is not marked successful.
    assert.strictEqual(after.action, 'pending');
    // The webhook path's redelivery (same stable eventId) is a duplicate, not a second credit.
    assert.strictEqual((await deliver(outcomeEvent)).skipped, true);
  });

  it('failed, blocked, escalated and pending-review outcomes need no payment provenance and behave as before', async () => {
    const cases = [
      { outcome: OUTCOME_TYPES.FAILED, eventType: EVENT_TYPES.RECOVERY_FAILED, tx: 'failed', decision: 'executed', action: 'failed' },
      { outcome: OUTCOME_TYPES.BLOCKED, eventType: EVENT_TYPES.RECOVERY_FAILED, tx: 'failed', decision: 'blocked', action: 'skipped' },
      { outcome: OUTCOME_TYPES.ESCALATED, eventType: EVENT_TYPES.RECOVERY_ESCALATED, tx: 'escalated', decision: 'executed', action: 'success', toolName: 'escalate_to_human' },
      { outcome: OUTCOME_TYPES.PENDING_REVIEW, eventType: EVENT_TYPES.RECOVERY_SCHEDULED, tx: 'failed', decision: 'pending_review', action: 'skipped', decisionStatus: 'pending_review' },
    ];
    for (const c of cases) {
      const p = await openPayment(A);
      if (c.decisionStatus) await pool.query('UPDATE decisions SET status = $2 WHERE id = $1', [p.decision.id, c.decisionStatus]);
      const res = await deliver(recoveredEvent(p.tx, p.decision, {
        outcome: c.outcome, eventType: c.eventType, toolName: c.toolName || 'attempt_recovery', recoveredAmount: undefined,
      }));
      assert.strictEqual(res.success, true, `${c.outcome}: ${JSON.stringify(res)}`);
      const s = await state(p);
      assert.strictEqual(s.tx, c.tx, c.outcome);
      assert.strictEqual(s.decision, c.decision, c.outcome);
      assert.strictEqual(s.action, c.action, c.outcome);
    }
  });

  it('provenance rules (pure): every check is required, and the tool name plays no part', () => {
    const tx = { merchantId: 'm1', amount: '100.00', currency: 'INR' };
    const decision = { transactionId: 't1' };
    const order = { razorpay_order_id: 'o1', merchant_id: 'm1', transaction_id: 't1', decision_id: null, amount: 10000, currency: 'INR', status: 'paid', razorpay_payment_id: 'p1', paid_at: new Date() };
    const webhookDeliveries = [{ event: 'payment.captured', merchant_id: null }];
    const event = { transactionId: 't1', caseId: 'c1', recoveredAmount: 100, currency: 'INR', details: { razorpayOrderId: 'o1', razorpayPaymentId: 'p1' } };
    const check = (over = {}) => evaluateRecoveredProvenance({ event, transaction: tx, decision, order, webhookDeliveries, ...over }).failedChecks;

    assert.deepStrictEqual(check(), []);
    for (const toolName of ['attempt_recovery', 'send_recovery_message', undefined]) {
      assert.deepStrictEqual(check({ event: { ...event, toolName } }), [], String(toolName));
    }
    assert.deepStrictEqual(check({ order: null }), ['order_not_found']);
    assert.deepStrictEqual(check({ order: { ...order, status: 'paid_duplicate' } }), ['order_not_paid']);
    assert.deepStrictEqual(check({ order: { ...order, paid_at: null } }), ['order_not_paid']);
    assert.deepStrictEqual(check({ order: { ...order, decision_id: 'c2' } }), ['order_case_mismatch']);
    assert.deepStrictEqual(check({ webhookDeliveries: [{ event: 'payment.failed', merchant_id: null }] }), ['no_verified_webhook']);
    assert.deepStrictEqual(check({ webhookDeliveries: [{ event: 'order.paid', merchant_id: 'm2' }] }), ['no_verified_webhook']);
    assert.deepStrictEqual(check({ webhookDeliveries: [{ event: 'order.paid', merchant_id: 'm1' }] }), []);
    assert.deepStrictEqual(check({ event: { ...event, recoveredAmount: undefined } }), ['amount_mismatch']);
    // No payment references in the event: missing, and they cannot match the order's payment.
    assert.deepStrictEqual(check({ event: { ...event, details: {} } }), ['payment_reference_missing', 'payment_id_mismatch']);
    assert.deepStrictEqual(check({ order: null, event: { ...event, details: {} } }), ['payment_reference_missing']);
  });

  // ---------------------------------------------------------------------------------------------
  // Shared helpers for the P2 regressions: a Razorpay order recorded exactly as order creation does,
  // then the post-signature webhook handler (no Razorpay call) settling it.
  async function createdOrder(p, { amount, decisionId }) {
    const suffix = uniq() + uniq();
    const ids = { orderId: `order_p2${suffix}`, paymentId: `pay_p2${suffix}` };
    await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, decision_id, purpose, amount, currency)
       VALUES ($1, $2, $3, $4, $5, 'recovery', $6, 'INR')`,
      [crypto.randomUUID(), ids.orderId, p.tx.merchantId, p.tx.id, decisionId, Math.round(amount * 100)]
    );
    return ids;
  }
  async function settleThroughWebhook(p, ids, amount) {
    const published = [];
    __setPublishersForTests({ outcome: async (payload) => { published.push(payload); } });
    try {
      const body = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: ids.paymentId, order_id: ids.orderId, status: 'captured', amount: Math.round(amount * 100), currency: 'INR', method: 'upi', notes: { recoveriq_transaction_id: p.tx.id } } } },
      };
      const webhook = await processRazorpayWebhook({ body, eventId: `evt_p2${uniq()}`, scopeMerchantId: null });
      assert.strictEqual(webhook.result, 'recovered');
    } finally {
      __setPublishersForTests({});
    }
    assert.strictEqual(published.length, 1);
    return published[0];
  }
  const ledgerRow = (eventId) => getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, eventId);
  const dlqRecordsFor = (txId) => audits(txId, 'recovery_outcome_rejected');

  describe('P2-1: a rejected forged outcome cannot suppress the genuine outcome with the same eventId', () => {
    it('forged first, provenance established later, genuine processed once, redeliveries skipped, replays still guarded', async () => {
      const p = await openPayment(A, { amount: 2200 });
      const before = await state(p);
      const ids = await createdOrder(p, { amount: 2200, decisionId: p.decision.id });
      // The genuine outcome's eventId is deterministic: anyone can compute it before the payment.
      const genuineEventId = stableUuid(`razorpay-recovered:${ids.paymentId}`);

      // 1. A forged recovered outcome arrives first, with that eventId and no verified payment.
      const forged = recoveredEvent(p.tx, p.decision, { eventId: genuineEventId, details: { razorpayOrderId: ids.orderId, razorpayPaymentId: ids.paymentId } });
      const rejected = await deliver(forged);
      await assertRejected(rejected, p, before, 'order_not_paid');
      assert.ok(rejected.failedChecks.includes('no_verified_webhook'));
      const afterReject = await ledgerRow(genuineEventId);
      assert.strictEqual(afterReject.status, 'dead_lettered');
      assert.strictEqual(afterReject.result.failureType, PROVENANCE_FAILURE_TYPE);

      // Redelivered while still unverified: rejected again, no second DLQ record or audit.
      const again = await deliver(forged);
      assert.strictEqual(again.duplicateRejection, true);
      assert.strictEqual(again.routedToDlq, false);
      assert.strictEqual((await dlqRecordsFor(p.tx.id)).length, 1);
      assert.deepStrictEqual(await state(p), before);

      // 2. The customer pays: a verified webhook establishes the paid-order provenance.
      const genuine = await settleThroughWebhook(p, ids, 2200);
      assert.strictEqual(genuine.eventId, genuineEventId, 'same deterministic eventId as the forged outcome');

      // 3. The genuine outcome is processed, despite the earlier rejection under its eventId.
      const applied = await deliver(genuine);
      assert.strictEqual(applied.success, true, JSON.stringify(applied));
      assert.ok(!applied.skipped);
      // The case's attempt_recovery action never ran (pending): a Checkout payment is not its result, so it is not marked successful.
      assert.deepStrictEqual(await state(p), { tx: 'recovered', recoveredAmount: 2200, decision: 'executed', finalAction: 'attempt_recovery', action: 'pending' });
      const done = await ledgerRow(genuineEventId);
      assert.strictEqual(done.status, 'completed');
      assert.deepStrictEqual(done.result.supersededProvenanceRejection.failedChecks, rejected.failedChecks);
      const resolved = (await audits(p.tx.id, 'resolved')).filter((m) => m.details?.outcomeEventId === genuineEventId);
      assert.strictEqual(resolved.length, 1);
      assert.strictEqual(resolved[0].details.paymentProvenance.verified, true);

      // 4. Redeliveries of the genuine outcome (and the forged one) are idempotently skipped.
      for (const redelivery of [genuine, genuine, forged]) {
        const r = await deliver(redelivery);
        assert.strictEqual(r.skipped, true);
        assert.strictEqual(r.reason, 'duplicate_event_id');
      }
      assert.strictEqual((await audits(p.tx.id, 'resolved')).filter((m) => m.details?.outcomeEventId === genuineEventId).length, 1);
      assert.strictEqual((await dlqRecordsFor(p.tx.id)).length, 1);
      const settled = await state(p);

      // 5. Replaying the forged outcome from the DLQ is refused: its original eventId is now completed.
      await assert.rejects(
        () => replayDlqEvent(rejected.dlqEventId, { replayedBy: 'p2-test', dryRun: true }),
        (err) => err.code === 'ORIGINAL_ALREADY_PROCESSED'
      );
      // Forced, it becomes a new event. Its references now match the verified payment, so it is
      // indistinguishable from that payment's outcome: applied idempotently, nothing counted twice.
      const forced = await replayDlqEvent(rejected.dlqEventId, { replayedBy: 'p2-test', dryRun: true, force: true });
      assert.strictEqual((await deliver(forced.replayedPayload)).success, true);
      assert.deepStrictEqual(await state(p), settled, 'same payment state and revenue');
      // A forged outcome without the verified payment's references is still rejected.
      assert.strictEqual((await deliver(recoveredEvent(p.tx, p.decision))).rejected, true);
      assert.deepStrictEqual(await state(p), settled);
      const revenue = await pool.query("SELECT count(*)::int AS n FROM transactions WHERE id = $1 AND status = 'recovered'", [p.tx.id]);
      assert.strictEqual(revenue.rows[0].n, 1);
    });

    it('a forced DLQ replay of a forged outcome is a new event and is still rejected', async () => {
      const p = await openPayment(A, { amount: 900 });
      const before = await state(p);
      const fake = recoveredEvent(p.tx, p.decision);
      const first = await deliver(fake);
      await assertRejected(first, p, before, 'payment_reference_missing');
      const forced = await replayDlqEvent(first.dlqEventId, { replayedBy: 'p2-test', dryRun: true, force: true });
      assert.notStrictEqual(forced.replayedPayload.eventId, fake.eventId);
      await assertRejected(await deliver(forced.replayedPayload), p, before, 'payment_reference_missing');
    });

    it('a provenance rejection recorded before this fix (no fingerprint) does not block the genuine outcome', async () => {
      const p = await openPayment(A, { amount: 1300 });
      const ids = await createdOrder(p, { amount: 1300, decisionId: p.decision.id });
      const genuineEventId = stableUuid(`razorpay-recovered:${ids.paymentId}`);
      // The ledger row the previous version wrote for a rejected outcome with this eventId.
      await pool.query(
        `INSERT INTO processed_events (consumer, event_id, status, transaction_id, result)
         VALUES ($1, $2, 'dead_lettered', $3, $4::jsonb)`,
        [CONSUMERS.OUTCOME_RECONCILER, genuineEventId, p.tx.id, JSON.stringify({ failureType: PROVENANCE_FAILURE_TYPE, dlqEventId: crypto.randomUUID(), rejection: { failedChecks: ['payment_reference_missing'] } })]
      );
      const genuine = await settleThroughWebhook(p, ids, 1300);
      const res = await deliver(genuine);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual((await state(p)).decision, 'executed');
      assert.strictEqual((await ledgerRow(genuineEventId)).status, 'completed');
    });

    it('other dead-lettered events (non-provenance failures) stay final', async () => {
      const p = await openPayment(A, { amount: 700 });
      const ev = await withVerifiedPayment(recoveredEvent(p.tx, p.decision));
      await pool.query(
        `INSERT INTO processed_events (consumer, event_id, status, transaction_id, result)
         VALUES ($1, $2, 'dead_lettered', $3, $4::jsonb)`,
        [CONSUMERS.OUTCOME_RECONCILER, ev.eventId, p.tx.id, JSON.stringify({ failureType: 'database_error', dlqEventId: crypto.randomUUID() })]
      );
      const res = await deliver(ev);
      assert.strictEqual(res.skipped, true);
      assert.strictEqual(res.reason, 'dead_lettered');
      assert.strictEqual((await state(p)).tx, 'failed', 'only an operator replay (a new eventId) re-applies it');
    });
  });

  describe('P2-2: case attribution comes only from persisted relationships', () => {
    const addCase = (p, status = 'pending_review') => createDecision({
      transactionId: p.tx.id, recommendedAction: 'attempt_recovery', guardrailResult: 'REQUIRE_APPROVAL', status, reasoning: 'Sibling case',
    });
    const caseStatus = async (id) => (await pool.query('SELECT status, final_action FROM decisions WHERE id = $1', [id])).rows[0];
    const actionsOf = async (decisionId) => (await pool.query('SELECT status FROM actions WHERE decision_id = $1 ORDER BY executed_at', [decisionId])).rows.map((r) => r.status);

    it('order without a case and several cases on the payment: the payment is recovered, no case or action is credited', async () => {
      const p = await openPayment(A, { amount: 1450 });
      const sibling = await addCase(p);
      const ids = await createdOrder(p, { amount: 1450, decisionId: null });
      const genuine = await settleThroughWebhook(p, ids, 1450);
      // The webhook names the payment's latest case: an arbitrary pick among several.
      assert.strictEqual(genuine.caseId, sibling.id);
      const mainBefore = await caseStatus(p.decision.id);

      const res = await deliver(genuine);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual(res.newState.caseAttribution.attributed, false);
      assert.strictEqual(res.newState.caseAttribution.reason, 'multiple_cases');
      assert.strictEqual(res.newState.actionStatus, 'unchanged');

      // Genuine confirmation is honoured: recovered, counted once.
      const tx = (await pool.query('SELECT status FROM transactions WHERE id = $1', [p.tx.id])).rows[0];
      assert.strictEqual(tx.status, 'recovered');
      // ...but no case is credited: the named case is not executed and gets no action; the other
      // case and its action are untouched.
      assert.deepStrictEqual(await caseStatus(p.decision.id), mainBefore);
      assert.deepStrictEqual(await actionsOf(p.decision.id), ['pending'], 'its action is not marked successful');
      assert.deepStrictEqual(await actionsOf(sibling.id), [], 'no action is created for the named case');
      // A still-pending case can never run on a settled payment: closed, credited to no case.
      const siblingRow = (await pool.query('SELECT status, agent_analyst_response FROM decisions WHERE id = $1', [sibling.id])).rows[0];
      assert.strictEqual(siblingRow.status, 'superseded');
      assert.strictEqual(siblingRow.agent_analyst_response.supersession.supersededBy, null);

      const resolved = (await audits(p.tx.id, 'resolved')).find((m) => m.details?.outcomeEventId === genuine.eventId);
      assert.strictEqual(resolved.details.caseId, null);
      assert.strictEqual(resolved.details.claimedCaseId, genuine.caseId);
      assert.strictEqual(resolved.details.caseAttribution.attributed, false);
      assert.strictEqual(resolved.details.paymentProvenance.verified, true);
    });

    it('a forged outcome naming another case of the same payment is rejected when the order names its case', async () => {
      const p = await openPayment(A, { amount: 1650 });
      const other = await addCase(p, 'blocked');
      const ids = await createdOrder(p, { amount: 1650, decisionId: p.decision.id });
      const genuine = await settleThroughWebhook(p, ids, 1650);
      const beforeOther = await caseStatus(other.id);
      const forged = { ...genuine, eventId: crypto.randomUUID(), caseId: other.id };
      const res = await deliver(forged);
      assert.strictEqual(res.rejected, true);
      assert.ok(res.failedChecks.includes('order_case_mismatch'), JSON.stringify(res.failedChecks));
      assert.deepStrictEqual(await caseStatus(other.id), beforeOther);
      assert.deepStrictEqual(await actionsOf(other.id), []);
    });

    it('a forged outcome naming a case of another payment is rejected, even when the order has no case', async () => {
      const p = await openPayment(A, { amount: 1150 });
      const elsewhere = await openPayment(A, { amount: 1150 });
      const ids = await createdOrder(p, { amount: 1150, decisionId: null });
      const genuine = await settleThroughWebhook(p, ids, 1150);
      const beforeElsewhere = await state(elsewhere);
      const forged = { ...genuine, eventId: crypto.randomUUID(), caseId: elsewhere.decision.id };
      const res = await deliver(forged);
      assert.strictEqual(res.rejected, true);
      assert.ok(res.failedChecks.includes('case_transaction_mismatch'));
      assert.ok(res.failedChecks.includes('order_case_mismatch'), 'the payment\'s only case is the attributed one');
      assert.deepStrictEqual(await state(elsewhere), beforeElsewhere);
    });

    it('order without a case but exactly one case on the payment: that case is credited (unambiguous)', async () => {
      const p = await openPayment(A, { amount: 1850 });
      const ids = await createdOrder(p, { amount: 1850, decisionId: null });
      const genuine = await settleThroughWebhook(p, ids, 1850);
      assert.strictEqual(genuine.caseId, p.decision.id);
      const res = await deliver(genuine);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.deepStrictEqual(res.newState.caseAttribution, { attributed: true, caseId: p.decision.id, source: 'single_case' });
      // The case's attempt_recovery action never ran (pending): a Checkout payment is not its result, so it is not marked successful.
      assert.deepStrictEqual(await state(p), { tx: 'recovered', recoveredAmount: 1850, decision: 'executed', finalAction: 'attempt_recovery', action: 'pending' });
    });

    it('order created for a case: that case is credited (normal reconciliation unchanged)', async () => {
      const p = await openPayment(A, { amount: 1950 });
      await addCase(p, 'blocked'); // other cases on the payment do not matter when the order names its case
      const ids = await createdOrder(p, { amount: 1950, decisionId: p.decision.id });
      const res = await deliver(await settleThroughWebhook(p, ids, 1950));
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.deepStrictEqual(res.newState.caseAttribution, { attributed: true, caseId: p.decision.id, source: 'order' });
      // The case's attempt_recovery action never ran (pending): a Checkout payment is not its result, so it is not marked successful.
      assert.deepStrictEqual(await state(p), { tx: 'recovered', recoveredAmount: 1950, decision: 'executed', finalAction: 'attempt_recovery', action: 'pending' });
    });
  });
  // ---------------------------------------------------------------------------------------------
  // Decision/action attribution: for a recovered outcome, which action is linked to the payment and
  // the case's final action come only from persisted data, never from the outcome's toolName,
  // toolOutput, toolParams, caseId, decisionId or actionId. One reconciliation per genuine payment.
  describe('Recovered outcomes: decision and action attribution come only from persisted data', () => {
    const actionRows = async (decisionId) => (await pool.query(
      'SELECT id, tool_name, status, result, tool_params FROM actions WHERE decision_id = $1 ORDER BY executed_at, id', [decisionId]
    )).rows;
    const decisionRow = async (id) => (await pool.query('SELECT status, final_action FROM decisions WHERE id = $1', [id])).rows[0];
    const txRow = async (id) => (await pool.query('SELECT status, metadata FROM transactions WHERE id = $1', [id])).rows[0];
    const paymentAudits = async (txId, paymentId) => (await audits(txId, 'resolved'))
      .filter((m) => m.details?.paymentProvenance?.razorpayPaymentId === paymentId);
    const recoveredRevenue = async (txId) => (await pool.query(
      "SELECT count(*)::int AS n, COALESCE(sum(amount), 0)::numeric AS total FROM transactions WHERE id = $1 AND status = 'recovered'", [txId]
    )).rows[0];

    /**
     * A case run through the real lifecycle: proposes attempt_recovery, the reviewer approves it and the
     * execution gate refuses it (RULE_DIRECT_RETRY_DISABLED: action persisted 'skipped'), then the
     * reviewer modifies it to send_recovery_message (second action, 'success').
     */
    async function refusedRetryThenRecoveryMessage(amount) {
      const tx = await createTransaction({
        merchantId: A.merchant.id, customerId: A.customer.id, amount, currency: 'INR', paymentMethod: 'card', status: 'failed', failureReason: 'insufficient_funds', attemptCount: 1,
      });
      const orch = await RecoveryOrchestrator.orchestrateRecovery({
        transaction: tx,
        customer: A.customer,
        options: {
          agent2Proposal: {
            agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'attempt_recovery', parameters: {},
            confidence: 0.9, rationale: 'Direct retry proposal requiring approval', reasonCodes: ['HIGH_VALUE'],
          },
        },
      });
      const decision = orch.decision;
      assert.strictEqual(decision.status, 'pending_review');

      await assert.rejects(
        () => ReviewService.approveCase(decision.id, { system: true, reviewerId: 'attr-test', reasoning: 'Approve the retry' }),
        (err) => err.code === 'DIRECT_RETRY_DISABLED' && err.details.ruleId === RULE_IDS.DIRECT_RETRY_DISABLED,
      );
      const refused = await actionRows(decision.id);
      assert.deepStrictEqual(refused.map((a) => [a.tool_name, a.status]), [['attempt_recovery', 'skipped']]);
      assert.strictEqual(refused[0].result.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);

      const modified = await ReviewService.modifyCase(decision.id, {
        system: true, reviewerId: 'attr-test', modifiedAction: 'send_recovery_message',
        modifiedParams: { channel: 'email' }, reasoning: 'Send a recovery link instead of a direct retry',
      });
      assert.strictEqual(modified.execution.success, true, JSON.stringify(modified.execution));
      const acts = await actionRows(decision.id);
      assert.deepStrictEqual(acts.map((a) => [a.tool_name, a.status]), [['attempt_recovery', 'skipped'], ['send_recovery_message', 'success']]);
      assert.strictEqual((await decisionRow(decision.id)).final_action, 'send_recovery_message');
      return { tx, decision, refusedAction: acts[0], messageAction: acts[1] };
    }

    it('A. refused direct retry, then a genuine Checkout payment: only the send_recovery_message action is linked; the refused attempt stays skipped', async () => {
      const p = await refusedRetryThenRecoveryMessage(65000);
      const ids = await createdOrder(p, { amount: 65000, decisionId: p.decision.id });
      const genuine = await settleThroughWebhook(p, ids, 65000);
      const refusedBefore = p.refusedAction;

      const res = await deliver(genuine);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual(res.newState.reconciledActionId, p.messageAction.id);
      assert.strictEqual(res.newState.actionStatus, 'success');

      const acts = await actionRows(p.decision.id);
      assert.strictEqual(acts.length, 2, 'no action created');
      const [refused, message] = acts;
      // 7. The refused attempt_recovery action is untouched.
      assert.strictEqual(refused.id, refusedBefore.id);
      assert.strictEqual(refused.status, 'skipped');
      assert.deepStrictEqual(refused.result, refusedBefore.result);
      assert.strictEqual(refused.result.paymentReconciliation, undefined);
      // The action whose link was paid is linked to the verified payment (status unchanged: success).
      assert.strictEqual(message.status, 'success');
      assert.strictEqual(message.result.paymentReconciliation.razorpayPaymentId, ids.paymentId);
      assert.strictEqual(message.result.paymentReconciliation.outcomeEventId, genuine.eventId);
      // 8. The persisted final action is unchanged.
      assert.deepStrictEqual(await decisionRow(p.decision.id), { status: 'executed', final_action: 'send_recovery_message' });
      // 10. Payment and revenue reconciled once.
      const t = await txRow(p.tx.id);
      assert.strictEqual(t.status, 'recovered');
      assert.strictEqual(t.metadata.recoveredAmount, 65000);
      assert.strictEqual((await recoveredRevenue(p.tx.id)).n, 1);
      const audit = await paymentAudits(p.tx.id, ids.paymentId);
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].details.toolName, 'send_recovery_message');
      assert.strictEqual(audit[0].details.reconciledActionId, p.messageAction.id);
    });

    it('A (other outcomes). a later send_recovery_message outcome updates that action, never the refused attempt_recovery', async () => {
      const p = await refusedRetryThenRecoveryMessage(61000);
      const res = await deliver({
        eventId: crypto.randomUUID(), eventType: EVENT_TYPES.RECOVERY_SCHEDULED, occurredAt: new Date().toISOString(),
        transactionId: p.tx.id, caseId: p.decision.id, outcome: OUTCOME_TYPES.AWAITING_CUSTOMER,
        toolName: 'send_recovery_message', currency: 'INR', version: 1, details: {},
      });
      assert.strictEqual(res.success, true, JSON.stringify(res));
      const [refused, message] = await actionRows(p.decision.id);
      assert.strictEqual(refused.status, 'skipped');
      assert.strictEqual(refused.result.outcomeEventId, undefined, 'the refused action is not touched');
      assert.strictEqual(message.status, 'success');
      assert.strictEqual(message.result.outcomeEventId, res.eventId);

      // Even an outcome naming the refused tool cannot turn the refused action into a success.
      const forcedSuccess = await deliver({
        eventId: crypto.randomUUID(), eventType: EVENT_TYPES.RECOVERY_SCHEDULED, occurredAt: new Date().toISOString(),
        transactionId: p.tx.id, caseId: p.decision.id, outcome: OUTCOME_TYPES.AWAITING_CUSTOMER,
        toolName: 'attempt_recovery', currency: 'INR', version: 1, details: { toolOutput: { success: true } },
      });
      assert.strictEqual(forcedSuccess.success, true, JSON.stringify(forcedSuccess));
      assert.strictEqual(forcedSuccess.newState.actionStatus, 'skipped');
      const after = await actionRows(p.decision.id);
      assert.deepStrictEqual(after.map((a) => [a.tool_name, a.status]), [['attempt_recovery', 'skipped'], ['send_recovery_message', 'success']]);
      assert.strictEqual(after[0].result.success, undefined);
      const audit = (await audits(p.tx.id, 'recovery_link_sent')).find((m) => m.details.outcomeEventId === forcedSuccess.eventId);
      assert.deepStrictEqual(audit.details.actionStatusChangeRefused, { actionId: refused.id, actionStatus: 'skipped', requestedActionStatus: 'success' });
    });

    /** A case whose persisted final action is send_recovery_message, with a refused retry, plus an unrelated sibling case. */
    async function persistedCase(amount, { messageAction = true } = {}) {
      const tx = await createTransaction({
        merchantId: A.merchant.id, customerId: A.customer.id, amount, currency: 'INR', paymentMethod: 'upi', status: 'failed', failureReason: 'bank_outage', attemptCount: 1,
      });
      const decision = await createDecision({
        transactionId: tx.id, recommendedAction: 'attempt_recovery', finalAction: 'send_recovery_message', guardrailResult: 'ALLOW', status: 'modified', reasoning: 'Attribution test case',
      });
      const refused = await createAction({ decisionId: decision.id, toolName: 'attempt_recovery', toolParams: { transactionId: tx.id }, status: 'skipped', result: { ruleId: RULE_IDS.DIRECT_RETRY_DISABLED } });
      const message = messageAction
        ? await createAction({ decisionId: decision.id, toolName: 'send_recovery_message', toolParams: { channel: 'email' }, status: 'success', result: { sent: true } })
        : null;
      const sibling = await createDecision({
        transactionId: tx.id, recommendedAction: 'escalate_to_human', guardrailResult: 'ALLOW', status: 'blocked', reasoning: 'Unrelated sibling case',
      });
      const siblingAction = await createAction({ decisionId: sibling.id, toolName: 'escalate_to_human', toolParams: {}, status: 'failed', result: { error: 'x' } });
      return { tx, decision, refused, message, sibling, siblingAction };
    }

    const forgedMetadata = (genuine, p) => ({
      ...genuine,
      eventId: crypto.randomUUID(),
      toolName: 'attempt_recovery',
      decisionId: p.sibling.id,
      actionId: p.refused.id,
      details: {
        ...genuine.details,
        toolOutput: { success: true, status: 'recovered', forged: true },
        toolParams: { forged: true, amount: 999999 },
        decisionId: p.sibling.id,
        actionId: p.refused.id,
      },
    });

    it('B. forged toolName/toolOutput/toolParams/decisionId/actionId with genuine payment references change no attribution', async () => {
      const p = await persistedCase(4200);
      const ids = await createdOrder(p, { amount: 4200, decisionId: p.decision.id });
      const genuine = await settleThroughWebhook(p, ids, 4200);
      const siblingBefore = { decision: await decisionRow(p.sibling.id), actions: await actionRows(p.sibling.id) };

      // The forged outcome (new eventId) arrives before the genuine one.
      const forged = forgedMetadata(genuine, p);
      const res = await deliver(forged);
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual(res.newState.reconciledActionId, p.message.id);

      // 3. Payment state correct, revenue counted once.
      const t = await txRow(p.tx.id);
      assert.strictEqual(t.status, 'recovered');
      assert.strictEqual(t.metadata.recoveredAmount, 4200);
      assert.strictEqual(t.metadata.toolOutput, undefined, 'event toolOutput not stored');
      assert.strictEqual(t.metadata.toolParams, undefined, 'event toolParams not stored');
      assert.strictEqual((await recoveredRevenue(p.tx.id)).n, 1);
      // 4. No unrelated decision or action modified.
      assert.deepStrictEqual(await decisionRow(p.sibling.id), siblingBefore.decision);
      assert.deepStrictEqual(await actionRows(p.sibling.id), siblingBefore.actions);
      const acts = await actionRows(p.decision.id);
      // 5. No synthetic action.
      assert.deepStrictEqual(acts.map((a) => [a.tool_name, a.status]), [['attempt_recovery', 'skipped'], ['send_recovery_message', 'success']]);
      assert.deepStrictEqual(acts[0].result, { ruleId: RULE_IDS.DIRECT_RETRY_DISABLED }, 'the named actionId is untouched');
      assert.strictEqual(acts[1].result.forged, undefined, 'event toolOutput not merged');
      assert.strictEqual(acts[1].result.sent, true);
      assert.deepStrictEqual(acts[1].tool_params, { channel: 'email' });
      // 6. Persisted final action unchanged.
      assert.deepStrictEqual(await decisionRow(p.decision.id), { status: 'executed', final_action: 'send_recovery_message' });
      const [audit] = await paymentAudits(p.tx.id, ids.paymentId);
      assert.strictEqual(audit.details.toolName, 'send_recovery_message');
      assert.strictEqual(audit.details.claimedToolName, 'attempt_recovery');
      assert.strictEqual(audit.details.details.toolOutput, undefined);
      assert.strictEqual(audit.details.channel, undefined);
      assert.strictEqual(audit.channel, 'email');

      // The genuine outcome afterwards: the payment is already reconciled, nothing changes or is audited again.
      const settled = { tx: await txRow(p.tx.id), decision: await decisionRow(p.decision.id), actions: await actionRows(p.decision.id) };
      const genuineRes = await deliver(genuine);
      assert.strictEqual(genuineRes.success, true, JSON.stringify(genuineRes));
      assert.strictEqual(genuineRes.paymentAlreadyReconciled, true);
      assert.deepStrictEqual({ tx: await txRow(p.tx.id), decision: await decisionRow(p.decision.id), actions: await actionRows(p.decision.id) }, settled);
      assert.strictEqual((await paymentAudits(p.tx.id, ids.paymentId)).length, 1);
    });

    it('B. no eligible action (none for the persisted final action): nothing is created or marked successful, payment still recovered', async () => {
      const p = await persistedCase(3300, { messageAction: false });
      const ids = await createdOrder(p, { amount: 3300, decisionId: p.decision.id });
      const genuine = await settleThroughWebhook(p, ids, 3300);
      for (const ev of [forgedMetadata(genuine, p), { ...forgedMetadata(genuine, p), toolName: 'send_recovery_message' }]) {
        assert.strictEqual((await deliver(ev)).success, true);
      }
      const acts = await actionRows(p.decision.id);
      assert.deepStrictEqual(acts.map((a) => [a.tool_name, a.status]), [['attempt_recovery', 'skipped']]);
      assert.deepStrictEqual(await decisionRow(p.decision.id), { status: 'executed', final_action: 'send_recovery_message' });
      assert.strictEqual((await txRow(p.tx.id)).status, 'recovered');
      assert.strictEqual((await paymentAudits(p.tx.id, ids.paymentId)).length, 1);
    });

    it('C. the same payment under new eventIds (sequential, concurrent, replay-shaped): one reconciliation, one resolved audit; same-eventId idempotency kept', async () => {
      const p = await persistedCase(2700);
      const ids = await createdOrder(p, { amount: 2700, decisionId: p.decision.id });
      const genuine = await settleThroughWebhook(p, ids, 2700);
      const copies = [0, 1, 2, 3].map(() => ({ ...genuine, eventId: crypto.randomUUID() }));
      const concurrent = await Promise.all([genuine, ...copies].map((ev) => deliver(ev)));
      assert.ok(concurrent.every((r) => r.success && !r.skipped), JSON.stringify(concurrent));
      assert.strictEqual(concurrent.filter((r) => !r.paymentAlreadyReconciled).length, 1, 'applied exactly once');
      const applied = concurrent.find((r) => !r.paymentAlreadyReconciled);

      // Later: a replay-shaped copy and another new eventId.
      const replayShaped = { ...genuine, eventId: crypto.randomUUID(), isReplay: true, originalEventId: genuine.eventId, replayedFromDlqId: crypto.randomUUID() };
      for (const ev of [replayShaped, { ...genuine, eventId: crypto.randomUUID() }]) {
        const r = await deliver(ev);
        assert.strictEqual(r.success, true, JSON.stringify(r));
        assert.strictEqual(r.paymentAlreadyReconciled, true);
      }
      const audit = await paymentAudits(p.tx.id, ids.paymentId);
      assert.strictEqual(audit.length, 1, 'one resolved audit for the payment');
      assert.strictEqual(audit[0].details.outcomeEventId, applied.eventId);
      const message = (await actionRows(p.decision.id)).find((a) => a.id === p.message.id);
      assert.strictEqual(message.result.paymentReconciliation.outcomeEventId, applied.eventId, 'attributed once');
      assert.strictEqual((await actionRows(p.decision.id)).length, 2);
      assert.strictEqual((await recoveredRevenue(p.tx.id)).n, 1);
      // Same-eventId redelivery: skipped by the ledger, as before.
      for (const ev of [genuine, copies[0]]) {
        const r = await deliver(ev);
        assert.strictEqual(r.skipped, true);
        assert.strictEqual(r.reason, 'duplicate_event_id');
      }
      assert.strictEqual((await paymentAudits(p.tx.id, ids.paymentId)).length, 1);
    });

    it('D. ambiguous attribution with forged metadata: payment recovered, no case, decision or action credited', async () => {
      const p = await persistedCase(1250);
      const ids = await createdOrder(p, { amount: 1250, decisionId: null });
      const genuine = await settleThroughWebhook(p, ids, 1250);
      const before = {
        main: { decision: await decisionRow(p.decision.id), actions: await actionRows(p.decision.id) },
        sibling: { decision: await decisionRow(p.sibling.id), actions: await actionRows(p.sibling.id) },
      };
      const res = await deliver({ ...forgedMetadata(genuine, p), caseId: genuine.caseId });
      assert.strictEqual(res.success, true, JSON.stringify(res));
      assert.strictEqual(res.newState.caseAttribution.attributed, false);
      assert.strictEqual(res.newState.actionStatus, 'unchanged');
      assert.strictEqual(res.newState.reconciledActionId, null);
      assert.strictEqual((await txRow(p.tx.id)).status, 'recovered');
      assert.deepStrictEqual({ decision: await decisionRow(p.decision.id), actions: await actionRows(p.decision.id) }, before.main);
      assert.deepStrictEqual({ decision: await decisionRow(p.sibling.id), actions: await actionRows(p.sibling.id) }, before.sibling);
      const audit = await paymentAudits(p.tx.id, ids.paymentId);
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].details.caseId, null);
      assert.strictEqual(audit[0].details.toolName, null);
      assert.strictEqual(audit[0].details.reconciledActionId, null);
      // A new eventId for the same payment adds nothing.
      assert.strictEqual((await deliver({ ...genuine, eventId: crypto.randomUUID() })).paymentAlreadyReconciled, true);
      assert.strictEqual((await paymentAudits(p.tx.id, ids.paymentId)).length, 1);
    });

    it('E. both P0 protections still hold: direct retry refused, retry scheduler off unless explicitly enabled', async () => {
      const refused = await executeTool('attempt_recovery', { transactionId: crypto.randomUUID(), amount: 10, currency: 'INR' });
      assert.strictEqual(refused.success, false);
      assert.strictEqual(refused.blocked, true);
      assert.strictEqual(refused.output?.ruleId ?? refused.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      for (const v of [undefined, '', 'false', '1', 'yes', 'TRUE ']) assert.strictEqual(isRetrySchedulerEnabled(v), v === 'TRUE ', String(v));
    });
  });
});
