/**
 * Regression: duplicate / stale review cases on one payment.
 *
 * QA found two cases (fa18c354, f9180b1a) on one transaction (c0a92acc). Approving the first
 * recovered the payment, but the second stayed in "Needs review", showed both Recovered and
 * Decision needed, skewed review counts, and returned 400 when approved.
 *
 * Lifecycle rule under test: once a payment is recovered or abandoned, every case still
 * pending review on it is closed as 'superseded'. Nothing is deleted, every closure is audited,
 * the review queue never offers such a case, and the payment is never charged twice.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { ReviewService } from '../services/review/index.js';
import { executeTool } from '../services/tools/index.js';
import { processOutcomeMessage, stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { EVENT_TYPES, OUTCOME_TYPES } from '../kafka/schemas/events.schema.js';
import { config } from '../services/config/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction, getTransactionById, updateTransactionStatus } from '../db/queries/transactions.queries.js';
import {
  createDecision,
  getDecisionById,
  getPendingReviewDecisions,
  supersedeStaleReviews,
} from '../db/queries/decisions.queries.js';
import { getActionsByDecisionId } from '../db/queries/actions.queries.js';
import { getMessagesByTransactionId } from '../db/queries/messages.queries.js';
import { closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { withProvenanceIfRecovered } from './helpers/payment-provenance-fixtures.js';

const ORIGINAL_ANALYSIS = {
  agent1: { recommendation: 'attempt_recovery', rationale: 'Funds likely available after payday' },
  agent2: { proposedAction: 'attempt_recovery', parameters: {} },
  policy: { decision: 'REQUIRE_APPROVAL', primaryRuleId: 'RULE_HIGH_VALUE_APPROVAL' },
};

async function paymentWithTwoPendingCases(label) {
  const customer = await findOrCreateCustomer({
    name: `Supersede ${label}`,
    email: `supersede.${label}.${Date.now()}.${crypto.randomUUID().slice(0, 6)}@example.com`,
  });
  const transaction = await createTransaction({
    customerId: customer.id,
    amount: 65000.0, // high value: held for review
    currency: 'INR',
    paymentMethod: 'card',
    status: 'failed',
    failureReason: 'insufficient_funds',
    attemptCount: 1,
  });
  const pendingCase = (reasoning) => createDecision({
    transactionId: transaction.id,
    recommendedAction: 'attempt_recovery',
    guardrailResult: 'REQUIRE_APPROVAL',
    status: 'pending_review',
    mlScore: 0.8,
    reasoning,
    agentAnalystResponse: ORIGINAL_ANALYSIS,
  });
  const first = await pendingCase('First case on this payment');
  const second = await pendingCase('Second case on the same payment');
  return { customer, transaction, first, second };
}

const txOf = async (id) => (await getTransactionById(id)).transaction;
const caseOf = async (id) => (await getDecisionById(id)).decision;
const inQueue = async (id) => (await getPendingReviewDecisions()).some((r) => r.decision.id === id);
const supersedeAudits = async (txId, caseId) =>
  (await getMessagesByTransactionId(txId)).filter((m) => m.eventTaken === 'review_superseded' && m.details?.caseId === caseId);

async function deliverOutcome(payload) {
  return processOutcomeMessage({
    topic: config.kafka.recoveryOutcomesTopic,
    partition: 0,
    // A recovered outcome carries the verified payment a webhook would publish (seeded paid order).
    message: { value: Buffer.from(JSON.stringify(await withProvenanceIfRecovered({ version: 1, currency: 'INR', occurredAt: new Date().toISOString(), eventId: crypto.randomUUID(), ...payload }))), offset: '0' },
    consumer: null,
    retryConfig: { jitter: false },
  });
}

/**
 * Settles the payment the only supported way: the recovered outcome that a verified Razorpay webhook
 * (recovery link + Checkout) publishes for the case it resolves, reconciled by the outcome consumer.
 */
async function settleThroughVerifiedPayment(transaction, decision) {
  const res = await deliverOutcome({
    eventType: EVENT_TYPES.RECOVERY_COMPLETED,
    outcome: OUTCOME_TYPES.RECOVERED,
    transactionId: transaction.id,
    caseId: decision.id,
    customerId: transaction.customerId,
    toolName: 'attempt_recovery',
    recoveredAmount: Number(transaction.amount),
    details: { recoveredVia: 'razorpay_checkout', webhookEventId: `test:${crypto.randomUUID()}` },
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
}

describe('Stale review cases on a settled payment (QA: fa18c354 / f9180b1a on c0a92acc)', () => {
  after(async () => {
    await stopOutcomeConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('approving a direct retry is refused: nothing is charged and both cases stay reviewable', async () => {
    const { transaction, first, second } = await paymentWithTwoPendingCases('approve-refused');
    const before = await txOf(transaction.id);

    await assert.rejects(
      () => ReviewService.approveCase(first.id, { system: true, reviewerId: 'qa_reviewer', reasoning: 'Approve first case' }),
      (err) => err.statusCode === 409 && err.code === 'DIRECT_RETRY_DISABLED'
    );

    const after = await txOf(transaction.id);
    assert.strictEqual(after.status, 'failed', 'a refused retry never settles the payment');
    assert.strictEqual(after.attemptCount, before.attemptCount);
    assert.strictEqual((await caseOf(first.id)).status, 'pending_review');
    assert.strictEqual((await caseOf(second.id)).status, 'pending_review');
    assert.ok(await inQueue(first.id));
    assert.ok(await inQueue(second.id));
    assert.strictEqual((await supersedeAudits(transaction.id, second.id)).length, 0);
    assert.ok((await getActionsByDecisionId(first.id)).every((a) => a.status === 'skipped'));
  });

  it('a verified payment settling one case closes the sibling as superseded, at once', async () => {
    const { transaction, first, second } = await paymentWithTwoPendingCases('approve');
    assert.ok(await inQueue(first.id));
    assert.ok(await inQueue(second.id));

    // The recovered outcome a verified Razorpay webhook publishes for the case it settles.
    await settleThroughVerifiedPayment(transaction, first);

    assert.strictEqual((await txOf(transaction.id)).status, 'recovered');
    assert.strictEqual((await caseOf(first.id)).status, 'executed');
    const sibling = await caseOf(second.id);
    assert.strictEqual(sibling.status, 'superseded');

    // History preserved: the original analysis is untouched, the closure is appended.
    assert.deepStrictEqual(sibling.agentAnalystResponse.agent1, ORIGINAL_ANALYSIS.agent1);
    assert.deepStrictEqual(sibling.agentAnalystResponse.policy, ORIGINAL_ANALYSIS.policy);
    assert.strictEqual(sibling.guardrailResult, 'REQUIRE_APPROVAL');
    assert.strictEqual(sibling.reasoning, 'Second case on the same payment');
    assert.strictEqual(sibling.agentAnalystResponse.supersession.supersededBy, first.id);
    assert.strictEqual(sibling.agentAnalystResponse.supersession.transactionStatus, 'recovered');
    assert.strictEqual(sibling.agentAnalystResponse.supersession.previousStatus, 'pending_review');

    // Audited once, and out of the review queue.
    const audits = await supersedeAudits(transaction.id, second.id);
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].details.supersededBy, first.id);
    assert.strictEqual(await inQueue(second.id), false);
  });

  it('approving the superseded sibling is refused and never charges the payment again', async () => {
    const { transaction, first, second } = await paymentWithTwoPendingCases('second-approve');
    await settleThroughVerifiedPayment(transaction, first);
    const attemptsAfterFirst = (await txOf(transaction.id)).attemptCount;

    await assert.rejects(
      () => ReviewService.approveCase(second.id, { system: true, reasoning: 'Late approval of the sibling' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_CASE_STATUS' && /superseded/.test(err.message)
    );

    assert.strictEqual((await txOf(transaction.id)).attemptCount, attemptsAfterFirst, 'no second payment attempt');
    assert.strictEqual((await txOf(transaction.id)).status, 'recovered');
    assert.strictEqual((await getActionsByDecisionId(second.id)).length, 0, 'nothing executed for the sibling');
    assert.strictEqual((await caseOf(second.id)).status, 'superseded');
  });

  it('a stale pending case left over on an already-recovered payment is hidden from the queue and closed when touched', async () => {
    // Legacy data shape: the payment was recovered elsewhere, the sibling stayed pending.
    const { transaction, first, second } = await paymentWithTwoPendingCases('legacy');
    await updateTransactionStatus(transaction.id, 'recovered');
    assert.strictEqual((await caseOf(second.id)).status, 'pending_review');
    assert.strictEqual(await inQueue(second.id), false, 'not offered for review');

    await assert.rejects(
      () => ReviewService.approveCase(second.id, { system: true, reasoning: 'Approve stale case' }),
      (err) => err.statusCode === 400 && err.code === 'TERMINAL_TRANSACTION_STATE' && err.details?.caseStatus === 'superseded'
    );
    assert.strictEqual((await caseOf(second.id)).status, 'superseded');
    assert.strictEqual((await getActionsByDecisionId(second.id)).length, 0);
    // Every stale case on the payment is closed, each audited exactly once.
    assert.strictEqual((await caseOf(first.id)).status, 'superseded');
    assert.strictEqual((await supersedeAudits(transaction.id, second.id)).length, 1);
    assert.strictEqual((await supersedeAudits(transaction.id, first.id)).length, 1);
  });

  it('two reviewers approving both siblings at the same time never charge the payment', async () => {
    const { transaction, first, second } = await paymentWithTwoPendingCases('race');
    const before = (await txOf(transaction.id)).attemptCount;

    const results = await Promise.allSettled([
      ReviewService.approveCase(first.id, { system: true, reviewerId: 'reviewer_a', reasoning: 'A' }),
      ReviewService.approveCase(second.id, { system: true, reviewerId: 'reviewer_b', reasoning: 'B' }),
    ]);
    const codes = results.map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code));
    assert.deepStrictEqual(codes, ['DIRECT_RETRY_DISABLED', 'DIRECT_RETRY_DISABLED'], JSON.stringify(codes));

    const tx = await txOf(transaction.id);
    assert.strictEqual(tx.status, 'failed');
    assert.strictEqual(tx.attemptCount, before, 'no charge');
    for (const id of [first.id, second.id]) {
      assert.strictEqual((await caseOf(id)).status, 'pending_review');
      assert.strictEqual((await getActionsByDecisionId(id)).filter((a) => a.status === 'success').length, 0);
    }
  });

  it('the payment tool re-checks under its lock and never charges a settled payment', async () => {
    const { transaction } = await paymentWithTwoPendingCases('tool');
    await updateTransactionStatus(transaction.id, 'recovered');
    const before = (await txOf(transaction.id)).attemptCount;

    const res = await executeTool('attempt_recovery', { transactionId: transaction.id, amount: 65000, currency: 'INR' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.blocked, true);
    assert.strictEqual(res.output.alreadySettled, true);
    assert.strictEqual(res.output.ruleId, 'RULE_TERMINAL_STATE_RECOVERED');
    assert.strictEqual((await txOf(transaction.id)).attemptCount, before);
  });

  it('outcome consumer: a recovered outcome supersedes siblings; late outcomes neither reopen them nor un-recover the payment', async () => {
    const { customer, transaction, first, second } = await paymentWithTwoPendingCases('consumer');

    const recovered = await deliverOutcome({
      eventType: EVENT_TYPES.RECOVERY_COMPLETED,
      outcome: OUTCOME_TYPES.RECOVERED,
      transactionId: transaction.id,
      caseId: first.id,
      customerId: customer.id,
      toolName: 'attempt_recovery',
      recoveredAmount: 65000,
    });
    assert.strictEqual(recovered.success, true);
    assert.strictEqual((await txOf(transaction.id)).status, 'recovered');
    assert.strictEqual((await caseOf(second.id)).status, 'superseded');
    assert.strictEqual((await supersedeAudits(transaction.id, second.id)).length, 1);

    // A late pending-review outcome for the sibling must not put it back in the queue.
    await deliverOutcome({
      eventType: EVENT_TYPES.RECOVERY_SCHEDULED,
      outcome: OUTCOME_TYPES.PENDING_REVIEW,
      transactionId: transaction.id,
      caseId: second.id,
      customerId: customer.id,
      toolName: 'attempt_recovery',
    });
    assert.strictEqual((await caseOf(second.id)).status, 'superseded');
    assert.strictEqual(await inQueue(second.id), false);

    // A late failure from another case must not mark the recovered payment unpaid.
    await deliverOutcome({
      eventType: EVENT_TYPES.RECOVERY_FAILED,
      outcome: OUTCOME_TYPES.FAILED,
      transactionId: transaction.id,
      caseId: second.id,
      customerId: customer.id,
      toolName: 'attempt_recovery',
    });
    assert.strictEqual((await txOf(transaction.id)).status, 'recovered');
  });

  it('supersedeStaleReviews is a no-op on an open payment and idempotent on a settled one', async () => {
    const { transaction, first, second } = await paymentWithTwoPendingCases('helper');

    assert.deepStrictEqual(await supersedeStaleReviews(transaction.id, { reason: 'test' }), []);
    assert.strictEqual((await caseOf(first.id)).status, 'pending_review');

    await updateTransactionStatus(transaction.id, 'abandoned');
    const closed = await supersedeStaleReviews(transaction.id, { reason: 'test' });
    assert.deepStrictEqual(closed.map((c) => c.id).sort(), [first.id, second.id].sort());
    assert.ok(closed.every((c) => c.transactionStatus === 'abandoned'));

    assert.deepStrictEqual(await supersedeStaleReviews(transaction.id, { reason: 'test' }), [], 'second call changes nothing');
    assert.strictEqual((await supersedeAudits(transaction.id, first.id)).length, 1, 'audited once');
  });
});
