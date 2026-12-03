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
import { processRazorpayWebhook, __setPublishersForTests } from '../services/payments/razorpay-payments.service.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { createAction } from '../db/queries/actions.queries.js';
import { CONSUMERS, getProcessedEvent } from '../db/queries/processed-events.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { seedVerifiedPayment, withVerifiedPayment } from './helpers/payment-provenance-fixtures.js';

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

    // Kafka redelivers the same event (e.g. after a restart): skipped from the ledger, no new DLQ record.
    const again = await deliver(ev);
    assert.strictEqual(again.skipped, true);
    assert.strictEqual(again.reason, 'dead_lettered');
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
    assert.deepStrictEqual(await state(p), { tx: 'recovered', recoveredAmount: 1999, decision: 'executed', finalAction: 'attempt_recovery', action: 'success' });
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
    assert.strictEqual(after.action, 'success');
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
});
