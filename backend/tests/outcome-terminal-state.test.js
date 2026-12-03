/**
 * Regression: a recovered payment must stay recovered.
 *
 * Incident (browser QA, merchant_default): payment bb8b9991 (₹4,999, Priya Sharma) was recovered on
 * 2026-11-09 by case 75eb7e8f. On 2026-11-13 the same payment-failure event (d9e86dda) was processed
 * a second time; the policy engine correctly blocked the duplicate (case 88de2f62, primary rule
 * RULE_TERMINAL_STATE_RECOVERED, secondary RULE_MAX_RETRIES_EXCEEDED), but 77 ms later the outcome
 * consumer reconciled that blocked outcome (recovery.failed / blocked) and wrote status 'failed' over
 * the recovered payment.
 *
 * Under test:
 *  - no outcome (blocked, failed, escalated, pending review, scheduled) moves a recovered payment back;
 *    abandoned only moves on to recovered;
 *  - the rule is checked against the row-locked current state, so a writer that settles the payment
 *    while an outcome is in flight still wins (the old read-then-write window);
 *  - a late pending-review outcome never re-opens a decided case;
 *  - a blocked duplicate never charges again and never puts the money back "at risk";
 *  - legitimate failure flows on open payments behave exactly as before;
 *  - tenants stay isolated; Ask RecoverIQ explains the duplicate block from database facts only,
 *    primary and secondary rules separately.
 *
 * All data lives in throwaway test merchants. The GenAI HTTP call is stubbed offline so the backend's
 * grounded fallback is what is tested (genai-service/tests/test_ask_engine.py covers the Python engine).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { processOutcomeMessage, settleOutcomeStatuses, stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { EVENT_TYPES, OUTCOME_TYPES } from '../kafka/schemas/events.schema.js';
import { config } from '../services/config/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { AskRecoverIQService } from '../services/ask/ask.service.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction, getTransactionById, getCustomerStats, updateTransactionStatus } from '../db/queries/transactions.queries.js';
import { createDecision, getDecisionById, getPendingReviewDecisions } from '../db/queries/decisions.queries.js';
import { createAction, getActionsByDecisionId } from '../db/queries/actions.queries.js';
import { createMessage, getMessagesByTransactionId } from '../db/queries/messages.queries.js';
import { getDashboardSummary } from '../db/queries/dashboard.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { withProvenanceIfRecovered } from './helpers/payment-provenance-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txOf = async (id) => (await getTransactionById(id)).transaction;
const caseOf = async (id) => (await getDecisionById(id)).decision;

const PRIMARY_REASON = 'Transaction is already successfully recovered. No action permitted.';
const SECONDARY_REASON = 'Transaction has already had 3 failed attempts (Max auto: 3). Merchant approval required.';

// A recovered outcome is delivered as a verified Razorpay webhook publishes it, backed by a seeded
// paid order (the consumer verifies it); every other outcome is delivered unchanged.
async function deliverOutcome(payload) {
  const event = await withProvenanceIfRecovered({ version: 1, currency: 'INR', occurredAt: new Date().toISOString(), eventId: crypto.randomUUID(), ...payload });
  return processOutcomeMessage({
    topic: config.kafka.recoveryOutcomesTopic,
    partition: 0,
    message: {
      value: Buffer.from(JSON.stringify(event)),
      offset: '0',
    },
    consumer: null,
    retryConfig: { jitter: false },
  });
}

const outcome = {
  recovered: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_COMPLETED, outcome: OUTCOME_TYPES.RECOVERED, toolName: 'attempt_recovery', recoveredAmount: parseFloat(tx.amount), transactionId: tx.id, caseId, customerId: tx.customerId }),
  failed: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED, toolName: 'attempt_recovery', transactionId: tx.id, caseId, customerId: tx.customerId }),
  // Exactly what the orchestrator publishes for a BLOCK (the incident's outcome 5394fac2)
  blocked: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.BLOCKED, toolName: 'attempt_recovery', transactionId: tx.id, caseId, customerId: tx.customerId, details: { guardrailDecision: 'BLOCK', ruleId: 'RULE_TERMINAL_STATE_RECOVERED' } }),
  escalated: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_ESCALATED, outcome: OUTCOME_TYPES.ESCALATED, toolName: 'escalate_to_human', transactionId: tx.id, caseId, customerId: tx.customerId }),
  pendingReview: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.PENDING_REVIEW, toolName: 'attempt_recovery', transactionId: tx.id, caseId, customerId: tx.customerId }),
  scheduled: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.SCHEDULED, toolName: 'schedule_retry', transactionId: tx.id, caseId, customerId: tx.customerId }),
  closed: (tx, caseId) => ({ eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.CLOSED, toolName: 'send_recovery_message', transactionId: tx.id, caseId, customerId: tx.customerId }),
};

/** A merchant with one customer; `payment()` creates a payment and cases on it. */
async function seedMerchant(label) {
  const merchant = await createTestMerchant(`Terminal ${label}`);
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Priya ${label} ${uniq()}`, email: `terminal.${label}.${uniq()}@example.com` });
  const payment = async ({ status = 'failed', amount = 4999, attemptCount = 1 } = {}) => createTransaction({
    merchantId: merchant.id, customerId: customer.id, amount, currency: 'INR', paymentMethod: 'upi', status, failureReason: 'bank_outage', attemptCount,
  });
  const addCase = async (tx, { status = 'executed', guardrail = 'ALLOW', analysis = {}, reasoning } = {}) => createDecision({
    transactionId: tx.id, recommendedAction: 'attempt_recovery', guardrailResult: guardrail, status, mlScore: 0.65,
    reasoning: reasoning || `Seeded ${status}`, agentAnalystResponse: analysis,
  });
  return { merchant, customer, payment, addCase };
}

/**
 * The incident's history on a fresh payment: failure event E handled by case A, which charged the
 * payment successfully (action + audit + reconciled recovered outcome).
 */
async function recoveredPayment(seed, { attemptCount = 3 } = {}) {
  const originalEventId = crypto.randomUUID();
  const tx = await seed.payment({ attemptCount });
  const caseA = await seed.addCase(tx, {
    analysis: { ruleId: 'RULE_POLICY_CLEAR', appliedRules: ['RULE_POLICY_CLEAR'], reasons: ["Action 'attempt_recovery' approved by automated policy engine."], lineage: { originalEventId, transactionId: tx.id, eventId: crypto.randomUUID() } },
  });
  await createAction({ decisionId: caseA.id, toolName: 'attempt_recovery', status: 'success', result: { status: 'recovered', success: true } });
  await createMessage({ transactionId: tx.id, eventTaken: 'action_executed', channel: 'system', details: { caseId: caseA.id, toolName: 'attempt_recovery', success: true, output: { status: 'recovered', success: true } } });
  const res = await deliverOutcome(outcome.recovered(tx, caseA.id));
  assert.strictEqual(res.success, true);
  assert.strictEqual((await txOf(tx.id)).status, 'recovered');
  return { tx: await txOf(tx.id), caseA, originalEventId };
}

describe('Recovered payments stay recovered (incident bb8b9991 / 88de2f62)', () => {
  let originalPost;
  let A;
  let B;

  before(async () => {
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('genai offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };
    A = await seedMerchant('A');
    B = await seedMerchant('B');
  });

  after(async () => {
    axios.post = originalPost;
    await stopOutcomeConsumer();
    await disconnectKafka();
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('lifecycle rules (pure): recovered is final, abandoned only to recovered, decided cases are not re-opened', () => {
    const s = (cur, req, decCur = 'executed', decReq = 'executed', isPendingReview = false) =>
      settleOutcomeStatuses({ currentTransactionStatus: cur, currentDecisionStatus: decCur, requestedTransactionStatus: req, requestedDecisionStatus: decReq, isPendingReview });
    for (const req of ['failed', 'escalated', 'abandoned', 'pending']) assert.strictEqual(s('recovered', req).transactionStatus, 'recovered');
    assert.strictEqual(s('abandoned', 'failed').transactionStatus, 'abandoned');
    assert.strictEqual(s('abandoned', 'recovered').transactionStatus, 'recovered');
    assert.strictEqual(s('failed', 'failed').transactionStatus, 'failed');
    assert.strictEqual(s('failed', 'escalated').transactionStatus, 'escalated');
    assert.strictEqual(s('failed', 'recovered').transactionStatus, 'recovered');
    assert.strictEqual(s('failed', 'failed', 'superseded', 'blocked').decisionStatus, 'superseded');
    assert.strictEqual(s('failed', 'failed', 'executed', 'pending_review', true).decisionStatus, 'executed');
    assert.strictEqual(s('failed', 'failed', 'pending_review', 'pending_review', true).decisionStatus, 'pending_review');
    assert.strictEqual(s('failed', 'failed', 'pending_review', 'blocked').decisionStatus, 'blocked');
  });

  it('successful recovery, then a duplicate payment.failed event: blocked, no second charge, payment stays recovered, nothing back at risk', async () => {
    const { tx, caseA, originalEventId } = await recoveredPayment(A);
    const { customer } = await getTransactionById(tx.id);

    // The same failure event delivered again (the incident): the real pipeline runs on it.
    const run = await RecoveryOrchestrator.orchestrateRecovery({
      transaction: tx, customer, customerStats: await getCustomerStats(customer.id), originalEventId,
    });
    assert.strictEqual(run.policyResult.decision, 'BLOCK');
    assert.strictEqual(run.policyResult.ruleId, 'RULE_TERMINAL_STATE_RECOVERED');
    if (run.outcomePayload.toolName === 'attempt_recovery') {
      // 3 attempts already: the retry ceiling also triggers, recorded as a secondary rule.
      assert.ok(run.policyResult.appliedRules.includes('RULE_MAX_RETRIES_EXCEEDED'), 'secondary rule recorded');
    }
    assert.strictEqual(run.outcomePayload.outcome, OUTCOME_TYPES.BLOCKED);
    assert.strictEqual(run.outcomePayload.recoveredAmount, 0);

    const res = await deliverOutcome(run.outcomePayload);
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(res.previousState.transactionStatus, 'recovered');
    assert.strictEqual(res.newState.transactionStatus, 'recovered');

    const after = await txOf(tx.id);
    assert.strictEqual(after.status, 'recovered');
    assert.strictEqual(after.attemptCount, 3, 'no further payment attempt');
    assert.strictEqual(Number(after.metadata.recoveredAmount), 4999);
    assert.strictEqual((await caseOf(run.decision.id)).status, 'blocked');
    assert.strictEqual((await caseOf(caseA.id)).status, 'executed');
    const dupActions = await getActionsByDecisionId(run.decision.id);
    assert.ok(dupActions.every((a) => a.status !== 'success'), 'the duplicate never executed a recovery');

    // Audited: the outcome asked for 'failed', the lifecycle rule kept 'recovered'.
    const audit = (await getMessagesByTransactionId(tx.id)).find((m) => m.details?.outcomeEventId === run.outcomePayload.eventId);
    assert.strictEqual(audit.eventTaken, 'blocked');
    assert.strictEqual(audit.details.transactionStatusAfter, 'recovered');
    assert.strictEqual(audit.details.statusChangeRefused.requestedTransactionStatus, 'failed');

    // Money: counted as recovered once, never at risk.
    const sum = await getDashboardSummary({ merchantId: A.merchant.id });
    const inr = sum.revenue.byCurrency.find((r) => r.currency === 'INR');
    assert.ok(inr.recoveredAmount >= 4999);
    const mine = await pool.query(
      `SELECT count(*)::int n FROM transactions t WHERE t.merchant_id = $1 AND t.status <> 'recovered'
          AND EXISTS (SELECT 1 FROM decisions d WHERE d.transaction_id = t.id)`, [A.merchant.id]);
    assert.strictEqual(sum.payments.open + sum.payments.closed, mine.rows[0].n, 'open/closed payments are exactly the non-recovered ones');
  });

  it('a blocked duplicate case outcome (recovery.failed / blocked) leaves a recovered payment recovered', async () => {
    const { tx } = await recoveredPayment(A);
    const dup = await A.addCase(tx, { status: 'blocked', guardrail: 'BLOCK' });
    const res = await deliverOutcome(outcome.blocked(tx, dup.id));
    assert.strictEqual(res.success, true);
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
    assert.strictEqual((await caseOf(dup.id)).status, 'blocked');
  });

  it('late outcomes after recovery (recovery.failed, escalated, scheduled, pending review, closed) never reverse it', async () => {
    const { tx, caseA } = await recoveredPayment(A);
    for (const make of [outcome.failed, outcome.escalated, outcome.scheduled, outcome.pendingReview, outcome.closed]) {
      const late = await A.addCase(tx, { status: 'executed' });
      assert.strictEqual((await deliverOutcome(make(tx, late.id))).success, true);
      assert.strictEqual((await txOf(tx.id)).status, 'recovered', `after a late ${make(tx, late.id).outcome} outcome`);
    }
    // Even a late failure for the very case that recovered it.
    await deliverOutcome(outcome.failed(tx, caseA.id));
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
  });

  it('outcomes arriving out of order end in the same settled state', async () => {
    for (const order of [['failed', 'blocked', 'recovered'], ['recovered', 'failed', 'blocked'], ['blocked', 'recovered', 'failed']]) {
      const tx = await A.payment();
      const cases = {};
      for (const kind of order) cases[kind] = await A.addCase(tx, { status: kind === 'blocked' ? 'blocked' : 'executed', guardrail: kind === 'blocked' ? 'BLOCK' : 'ALLOW' });
      for (const kind of order) assert.strictEqual((await deliverOutcome(outcome[kind](tx, cases[kind].id))).success, true);
      assert.strictEqual((await txOf(tx.id)).status, 'recovered', `order ${order.join(' -> ')}`);
    }

    // A late pending-review outcome never puts an already-decided case back in the review queue.
    const tx = await A.payment();
    const decided = await A.addCase(tx, { status: 'executed' });
    await deliverOutcome(outcome.pendingReview(tx, decided.id));
    assert.strictEqual((await caseOf(decided.id)).status, 'executed');
    const queue = await getPendingReviewDecisions({ merchantId: A.merchant.id });
    assert.ok(!queue.some((r) => r.decision.id === decided.id));

    // Abandoned can still become recovered (the customer paid after all), but not failed.
    const ab = await A.payment({ status: 'abandoned' });
    const abCase = await A.addCase(ab);
    await deliverOutcome(outcome.failed(ab, abCase.id));
    assert.strictEqual((await txOf(ab.id)).status, 'abandoned');
    await deliverOutcome(outcome.recovered(ab, abCase.id));
    assert.strictEqual((await txOf(ab.id)).status, 'recovered');
  });

  it('a payment settled while a failure outcome is in flight stays recovered (row lock, no read-then-write window)', async () => {
    const tx = await A.payment();
    const late = await A.addCase(tx, { status: 'blocked', guardrail: 'BLOCK' });

    // Another writer (e.g. the attempt_recovery tool) recovers the payment but has not committed yet.
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE transactions SET status = 'recovered' WHERE id = $1", [tx.id]);

      // The consumer reads its snapshot ('failed': the recovery is not committed), then waits for the lock.
      const inFlight = deliverOutcome(outcome.blocked(tx, late.id));
      await sleep(600);
      await writer.query('COMMIT');
      const res = await inFlight;
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.previousState.transactionStatus, 'recovered', 'decided against the locked, current row');
    } finally {
      writer.release();
    }
    assert.strictEqual((await txOf(tx.id)).status, 'recovered');
  });

  it('concurrent outcome processing on one payment always ends recovered', async () => {
    for (let round = 0; round < 4; round += 1) {
      const tx = await A.payment();
      const ok = await A.addCase(tx);
      const others = await Promise.all([1, 2, 3].map(() => A.addCase(tx, { status: 'blocked', guardrail: 'BLOCK' })));
      const results = await Promise.all([
        deliverOutcome(outcome.failed(tx, others[0].id)),
        deliverOutcome(outcome.recovered(tx, ok.id)),
        deliverOutcome(outcome.blocked(tx, others[1].id)),
        deliverOutcome(outcome.escalated(tx, others[2].id)),
        updateTransactionStatus(tx.id, 'failed', true),
      ]);
      assert.ok(results.slice(0, 4).every((r) => r.success === true));
      assert.strictEqual((await txOf(tx.id)).status, 'recovered', `round ${round}`);
    }
  });

  it('direct status writes cannot move a settled payment back (tools / review path)', async () => {
    const { tx } = await recoveredPayment(A);
    const kept = await updateTransactionStatus(tx.id, 'failed', true);
    assert.strictEqual(kept.status, 'recovered');
    assert.strictEqual(kept.attemptCount, tx.attemptCount, 'a refused write does not count an attempt');
    assert.strictEqual((await updateTransactionStatus(tx.id, 'escalated')).status, 'recovered');

    const ab = await A.payment({ status: 'abandoned' });
    assert.strictEqual((await updateTransactionStatus(ab.id, 'escalated')).status, 'abandoned');
    assert.strictEqual((await updateTransactionStatus(ab.id, 'recovered')).status, 'recovered');

    const open = await A.payment({ attemptCount: 1 });
    const failedAgain = await updateTransactionStatus(open.id, 'failed', true);
    assert.strictEqual(failedAgain.status, 'failed');
    assert.strictEqual(failedAgain.attemptCount, 2, 'legitimate attempts still counted');
    assert.strictEqual(await updateTransactionStatus(crypto.randomUUID(), 'failed'), null);
  });

  it('legitimate failure flows on open payments are unchanged', async () => {
    const check = async (make, expectTx, expectCase, caseInit = {}) => {
      const tx = await A.payment();
      const c = await A.addCase(tx, caseInit);
      const res = await deliverOutcome(make(tx, c.id));
      assert.strictEqual(res.success, true);
      assert.strictEqual((await txOf(tx.id)).status, expectTx, `${make(tx, c.id).outcome}: payment`);
      assert.strictEqual((await caseOf(c.id)).status, expectCase, `${make(tx, c.id).outcome}: case`);
      return { tx, c };
    };
    const { c: failedCase } = await check(outcome.failed, 'failed', 'executed');
    assert.strictEqual((await getActionsByDecisionId(failedCase.id))[0].status, 'failed');
    await check(outcome.blocked, 'failed', 'blocked', { status: 'blocked', guardrail: 'BLOCK' });
    await check(outcome.escalated, 'escalated', 'executed');
    await check(outcome.closed, 'abandoned', 'executed');
    await check(outcome.scheduled, 'failed', 'executed');
    const { c: held } = await check(outcome.pendingReview, 'failed', 'pending_review', { status: 'pending_review', guardrail: 'REQUIRE_APPROVAL' });
    assert.ok((await getPendingReviewDecisions({ merchantId: A.merchant.id })).some((r) => r.decision.id === held.id));
    await check(outcome.recovered, 'recovered', 'executed');
  });

  it('tenant isolation: one merchant\'s outcomes and explanations never touch or reveal another\'s', async () => {
    const a = await recoveredPayment(A);
    const bTx = await B.payment();
    const bCase = await B.addCase(bTx, { status: 'blocked', guardrail: 'BLOCK' });
    const dupA = await A.addCase(a.tx, { status: 'blocked', guardrail: 'BLOCK', analysis: { ruleId: 'RULE_TERMINAL_STATE_RECOVERED', appliedRules: ['RULE_TERMINAL_STATE_RECOVERED'], reasons: [PRIMARY_REASON], lineage: { originalEventId: a.originalEventId } } });

    await deliverOutcome(outcome.blocked(a.tx, dupA.id));
    assert.strictEqual((await txOf(a.tx.id)).status, 'recovered');
    assert.strictEqual((await txOf(bTx.id)).status, 'failed', 'merchant B untouched');
    assert.strictEqual((await caseOf(bCase.id)).status, 'blocked');

    // Merchant B cannot read merchant A's case; merchant A's evidence names only A's cases.
    assert.deepStrictEqual(await AskRecoverIQService.gatherEvidence({ question: 'Why was this case blocked?', caseId: dupA.id, merchantId: B.merchant.id }), []);
    const evA = await AskRecoverIQService.gatherEvidence({ question: 'Why was this case blocked?', caseId: dupA.id, merchantId: A.merchant.id });
    const text = JSON.stringify(evA);
    assert.ok(!text.includes(bCase.id.slice(0, 8)) && !text.includes(bTx.id));
    const history = evA.find((e) => e.stage === 'payment_history');
    assert.strictEqual(history.recoveredByCaseId, a.caseA.id);
  });

  describe('Ask RecoverIQ: explaining the blocked duplicate from database facts', () => {
    // The incident exactly as recorded: payment recovered by case A, the same failure event processed
    // again -> case B blocked (primary + secondary rule), B's outcome then wrote 'failed' over the row
    // (before this fix). Seeded directly so the current status is the regressed one QA saw.
    async function incident() {
      const { tx, caseA, originalEventId } = await recoveredPayment(A);
      const caseB = await A.addCase(tx, {
        status: 'blocked', guardrail: 'BLOCK',
        analysis: {
          ruleId: 'RULE_TERMINAL_STATE_RECOVERED',
          appliedRules: ['RULE_TERMINAL_STATE_RECOVERED', 'RULE_MAX_RETRIES_EXCEEDED'],
          reasons: [PRIMARY_REASON, SECONDARY_REASON],
          evaluatedAt: new Date().toISOString(),
          lineage: { originalEventId, transactionId: tx.id, eventId: crypto.randomUUID() },
        },
      });
      await createAction({ decisionId: caseB.id, toolName: 'attempt_recovery', status: 'skipped', result: { outcome: 'blocked' } });
      const lastOutcomeEventId = crypto.randomUUID();
      await createMessage({ transactionId: tx.id, eventTaken: 'blocked', channel: 'system_reconciliation', details: { caseId: caseB.id, outcomeEventId: lastOutcomeEventId, eventType: 'recovery.failed', outcome: 'blocked' } });
      await pool.query(
        "UPDATE transactions SET status = 'failed', metadata = metadata || $2::jsonb WHERE id = $1",
        [tx.id, JSON.stringify({ lastOutcomeEventId, lastOutcomeType: 'recovery.failed' })]
      );
      return { tx, caseA, caseB, originalEventId };
    }

    it('names the original failure, the recovering case, the duplicate event, and both rules separately', async () => {
      const { caseA, caseB, originalEventId } = await incident();
      const res = await AskRecoverIQService.ask({ question: 'Why was this case blocked?', caseId: caseB.id, merchantId: A.merchant.id });
      assert.strictEqual(res.isGrounded, true);
      const [primaryPart, secondaryPart] = res.answer.split('\n\n');
      assert.match(primaryPart, /primary rule \*\*RULE_TERMINAL_STATE_RECOVERED\*\*: Transaction is already successfully recovered/);
      assert.ok(!primaryPart.includes('RULE_MAX_RETRIES_EXCEEDED') && !primaryPart.includes('3 failed attempts'), 'rules are not merged');
      assert.match(secondaryPart, /Secondary rule, also triggered and recorded separately: \*\*RULE_MAX_RETRIES_EXCEEDED\*\*: Transaction has already had 3 failed attempts/);
      assert.match(res.answer, /first failed at .* \(bank_outage, upi\)/);
      assert.ok(res.answer.includes(`by case ${caseA.id.slice(0, 8)} via attempt_recovery (payment captured)`));
      assert.ok(res.answer.includes(`same payment-failure event ${originalEventId.slice(0, 8)} was processed a second time`));
      assert.ok(res.answer.includes(`No payment attempt was made for case ${caseB.id.slice(0, 8)}`));
      assert.match(res.answer, /currently shows status 'failed', which conflicts with the recovery above; it was last written .* from case/);
      assert.deepStrictEqual(res.evidence.map((e) => e.stage), ['Policy Guardrail', 'Payment History']);
    });

    it('"Why was the latest case blocked?" finds the same case without a selection', async () => {
      const { caseB } = await incident();
      const res = await AskRecoverIQService.ask({ question: 'Why was the latest case blocked?', merchantId: A.merchant.id });
      assert.ok(res.answer.startsWith('The latest blocked case,'));
      assert.ok(res.answer.includes(`case ${caseB.id.slice(0, 8)}`));
      assert.match(res.answer, /RULE_TERMINAL_STATE_RECOVERED/);
      assert.match(res.answer, /RULE_MAX_RETRIES_EXCEEDED/);
    });

    it('a block on a payment that was never recovered invents no recovery history', async () => {
      const tx = await A.payment();
      const c = await A.addCase(tx, { status: 'blocked', guardrail: 'BLOCK', analysis: { ruleId: 'RULE_FRAUD_RISK', appliedRules: ['RULE_FRAUD_RISK'], reasons: ['High fraud risk.'] } });
      const res = await AskRecoverIQService.ask({ question: 'Why was this case blocked?', caseId: c.id, merchantId: A.merchant.id });
      assert.match(res.answer, /RULE_FRAUD_RISK/);
      assert.ok(!/recovered at|recovered by|Secondary rule/.test(res.answer));
      assert.ok(!res.evidence.some((e) => e.stage === 'Payment History'));
    });
  });
});
