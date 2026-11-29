/**
 * Dashboard analytics consistency: blocked cases, human review rate and top failure reasons.
 *
 * These three metrics used to come from separate Ask RecoverIQ queries (guardrail-only "blocked",
 * a decision-date window, failure reasons over payments the agents never saw, currencies added
 * together) while the dashboard derived failure reasons from the latest 100 cases. They are now
 * part of GET /api/dashboard/summary, over the complete dataset, and Ask answers from it.
 *
 * Merchant A: 118 cases on 114 payments (> 100), with
 *  - blocked cases older than the latest 100 cases, one of them on a payment recovered by another
 *    case and one on a closed payment, plus an execution-gate block and a block on approval;
 *  - every human review outcome (awaiting, approved, modified, rejected, blocked on re-check,
 *    superseded, stale pending on a settled payment);
 *  - several cases on one payment; blank and whitespace failure reasons; INR and USD;
 *  - a payment with no case (never counted).
 * Merchant B: a distinctive tenant whose figures must never appear in A's.
 * All data lives in throwaway test merchants.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { createApp } from '../app.js';
import { closeDatabasePool } from '../db/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision, getRecentDecisions } from '../db/queries/decisions.queries.js';
import { getDashboardSummary, buildFailureReasons } from '../db/queries/dashboard.queries.js';
import { formatAmount } from '../services/ask/analytics.service.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';
import { countByOutcome } from '../../frontend/src/lib/format.js';

const uniq = () => crypto.randomUUID().slice(0, 8);

const ALLOW = (status = 'executed') => ({ status, guardrail: 'ALLOW' });
const REVIEW = (status) => ({ status, guardrail: 'REQUIRE_APPROVAL' });
const BLOCK = { status: 'blocked', guardrail: 'BLOCK' };

async function seedTenant(label) {
  const merchant = await createTestMerchant(`Consistency ${label}`);
  const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Ravi ${label} ${uniq()}`, email: `cons.${label}.${uniq()}@example.com` });
  const payment = async ({ amount, txStatus = 'failed', currency = 'INR', reason = 'insufficient_funds', cases = [] }) => {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount, currency, paymentMethod: 'card', status: txStatus, failureReason: reason,
    });
    const ids = [];
    for (const c of cases) {
      const d = await createDecision({
        transactionId: tx.id,
        recommendedAction: 'attempt_recovery',
        guardrailResult: c.guardrail,
        status: c.status,
        reasoning: `seed ${c.status}`,
        mlScore: 0.5,
      });
      ids.push(d.id);
    }
    return { tx, ids };
  };
  return { merchant, admin, payment };
}

describe('Dashboard analytics: blocked, human review rate and failure reasons share one complete-dataset definition', () => {
  let server, http, A, B;
  let originalPost;

  const ask = (t, question) =>
    http.post('/api/admin/recovery-cases/ask', { question }, { headers: bearer(t.admin.token) }).then((r) => {
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      return r.data.data;
    });

  before(async () => {
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('genai offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };

    A = await seedTenant('A');
    // Oldest first: these blocked cases end up outside the latest 100 cases.
    await A.payment({ amount: 50000, txStatus: 'recovered', reason: 'card_expired', cases: [ALLOW(), BLOCK, REVIEW('pending_review')] });
    await A.payment({ amount: 2000, reason: 'card_expired', cases: [ALLOW('blocked')] }); // execution gate refusal
    await A.payment({ amount: 400, txStatus: 'abandoned', reason: 'high_risk_fraud', cases: [BLOCK] });
    for (let i = 0; i < 100; i++) await A.payment({ amount: 1000, cases: [ALLOW()] });
    // Human review outcomes (bank_outage, 3,000 each).
    const review = (status, txStatus = 'failed', extra = []) => A.payment({ amount: 3000, txStatus, reason: 'bank_outage', cases: [...extra, REVIEW(status)] });
    await review('pending_review');
    await review('pending_review');
    await review('executed', 'recovered');
    await review('modified');
    await review('rejected');
    await review('blocked');
    await review('superseded', 'recovered', [ALLOW()]);
    // Missing failure reasons.
    await A.payment({ amount: 700, reason: '', cases: [ALLOW()] });
    await A.payment({ amount: 10, currency: 'USD', reason: '   ', cases: [ALLOW()] });
    // Second currency.
    await A.payment({ amount: 40, currency: 'USD', txStatus: 'recovered', cases: [ALLOW(), ALLOW()] });
    await A.payment({ amount: 15, currency: 'USD', cases: [ALLOW()] });
    // A payment the agents never saw: no case, never counted.
    await A.payment({ amount: 99999, cases: [] });

    B = await seedTenant('B');
    await B.payment({ amount: 777777, reason: 'insufficient_funds', cases: [BLOCK, REVIEW('pending_review')] });

    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
  });

  after(async () => {
    axios.post = originalPost;
    for (const t of [A, B].filter(Boolean)) {
      await http.post('/api/admin/recovery-cases/ask/history/clear', {}, { headers: bearer(t.admin.token) }).catch(() => {});
    }
    if (server) await new Promise((r) => server.close(r));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('counts the complete dataset: 118 cases on 114 payments, a payment without a case excluded', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.deepStrictEqual(s.cases, { total: 118, uniquePayments: 114 });
  });

  it('blocked: every blocked case over all records, split by stage and by what happened to the payment', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.deepStrictEqual(s.blocked, {
      cases: 4,
      payments: 4,
      byStage: { policy: 2, approvalRecheck: 1, executionGate: 1, other: 0 },
      onRecoveredPayments: 1,
      onClosedPayments: 1,
      onOpenPayments: 2,
      caseRate: 3.4,
    });
    // The outcome breakdown's "Blocked" group is the open remainder (no 'failed' cases here).
    assert.strictEqual(s.outcomes.stopped, s.blocked.onOpenPayments);

    // The latest 100 cases see only one of them: the old window under-counted.
    const recent = await getRecentDecisions(100, { merchantId: A.merchant.id });
    assert.strictEqual(recent.filter((r) => r.decision.status === 'blocked').length, 1);

    // Same rows classified independently.
    const all = await getRecentDecisions(1000, { merchantId: A.merchant.id });
    assert.strictEqual(all.length, 118);
    assert.strictEqual(all.filter((r) => r.decision.status === 'blocked').length, s.blocked.cases);
    const ui = countByOutcome(all);
    for (const g of Object.keys(s.outcomes)) assert.strictEqual(ui[g], s.outcomes[g], `outcome group ${g}`);
  });

  it('human review rate: case and payment rates kept apart, every routed case in exactly one outcome', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    const hr = s.humanReview;
    assert.deepStrictEqual(hr.cases, { routed: 8, total: 118, rate: 6.8 });
    assert.deepStrictEqual(hr.payments, { routed: 8, total: 114, rate: 7 });
    assert.deepStrictEqual(hr.outcomes, {
      awaiting: 2, approved: 1, modified: 1, rejected: 1, blocked: 1, superseded: 1, staleOnSettledPayments: 1, other: 0,
    });
    assert.strictEqual(Object.values(hr.outcomes).reduce((a, b) => a + b, 0), hr.cases.routed);
    assert.strictEqual(hr.decidedByReviewer, 4);
    assert.strictEqual(hr.approvalRate, 50);
    // "Awaiting" is the review queue / pending review figure.
    assert.strictEqual(hr.outcomes.awaiting, s.pendingReview.cases);

    const all = await getRecentDecisions(1000, { merchantId: A.merchant.id });
    assert.strictEqual(all.filter((r) => r.decision.guardrailResult === 'REQUIRE_APPROVAL').length, hr.cases.routed);
  });

  it('failure reasons: all records, payments and cases apart, money once per payment and per currency, blanks as unknown', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    const r = s.failureReasons;
    assert.deepStrictEqual(r.map((x) => x.reason), ['insufficient_funds', 'bank_outage', 'card_expired', 'unknown', 'high_risk_fraud']);
    assert.deepStrictEqual(r[0], {
      reason: 'insufficient_funds',
      cases: 103,
      payments: 102,
      recoveredPayments: 1,
      paymentRecoveryRate: 1,
      byCurrency: [
        { currency: 'INR', payments: 100, recoveredPayments: 0, amount: 100000, recoveredAmount: 0 },
        { currency: 'USD', payments: 2, recoveredPayments: 1, amount: 55, recoveredAmount: 40 },
      ],
    });
    const card = r.find((x) => x.reason === 'card_expired');
    assert.deepStrictEqual([card.cases, card.payments, card.recoveredPayments], [4, 2, 1]);
    assert.deepStrictEqual(card.byCurrency, [{ currency: 'INR', payments: 2, recoveredPayments: 1, amount: 52000, recoveredAmount: 50000 }],
      '50,000 counted once although the payment has 3 cases');
    const unknown = r.find((x) => x.reason === 'unknown');
    assert.deepStrictEqual(unknown.byCurrency.map((c) => [c.currency, c.amount]), [['INR', 700], ['USD', 10]]);

    // Totals reconcile with the summary: every payment and case under exactly one reason.
    assert.strictEqual(r.reduce((a, x) => a + x.payments, 0), s.payments.total);
    assert.strictEqual(r.reduce((a, x) => a + x.cases, 0), s.cases.total);
    // The payment without a case (99,999) is not attributed to any reason.
    assert.ok(!JSON.stringify(r).includes('99999'));
  });

  it('buildFailureReasons orders by payments, then cases, then name', () => {
    const rows = buildFailureReasons([
      { reason: 'b', currency: 'INR', cases: 2, payments: 1, recovered_payments: 0, amount: '10', recovered_amount: '0' },
      { reason: 'a', currency: 'INR', cases: 1, payments: 1, recovered_payments: 1, amount: '5', recovered_amount: '5' },
      { reason: 'c', currency: 'INR', cases: 1, payments: 1, recovered_payments: 0, amount: '1', recovered_amount: '0' },
    ]);
    assert.deepStrictEqual(rows.map((x) => x.reason), ['b', 'a', 'c']);
  });

  it('GET /api/dashboard/summary carries the same three metrics', async () => {
    const res = await http.get('/api/dashboard/summary', { headers: bearer(A.admin.token) });
    assert.strictEqual(res.status, 200);
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.deepStrictEqual(res.data.data.blocked, s.blocked);
    assert.deepStrictEqual(res.data.data.humanReview, s.humanReview);
    assert.deepStrictEqual(res.data.data.failureReasons, s.failureReasons);
  });

  it('Ask RecoverIQ answers the three metrics with the dashboard figures', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });

    const blocked = await ask(A, 'How many cases were blocked?');
    assert.strictEqual(blocked.metric, 'blocked');
    assert.match(blocked.answer, /\*\*4 cases\*\* of 118 across all time were blocked \(3\.4% of cases\), on 4 unique payments/);
    assert.match(blocked.answer, /2 by the policy engine/);
    assert.match(blocked.answer, /1 when the policy was re-checked on approval/);
    assert.match(blocked.answer, /1 by the final execution gate/);
    assert.match(blocked.answer, new RegExp(`shows ${s.outcomes.stopped} cases`));
    assert.ok(blocked.evidence.some((e) => e.ruleId === 'dashboard_summary' && /Blocked cases .*: 4 on 4 payments/.test(e.detail)));

    const rate = await ask(A, 'What is the human review rate?');
    assert.strictEqual(rate.metric, 'human_review_rate');
    assert.match(rate.answer, /\*\*6\.8%\*\* of cases across all time went to human review: 8 of 118 cases/);
    assert.match(rate.answer, /By payment, 7% \(8 of 114 unique payments\)/);
    assert.match(rate.answer, /2 still awaiting a reviewer, 1 approved, 1 approved with changes, 1 rejected, 1 blocked when the policy was re-checked/);
    assert.match(rate.answer, /Reviewers acted on 4 cases; 50% went ahead/);

    const reasons = await ask(A, 'What are the most common failure reasons?');
    assert.strictEqual(reasons.metric, 'top_failure_reasons');
    assert.match(reasons.answer, /across 114 failed payments and 118 cases/);
    assert.ok(reasons.answer.includes(`1. Insufficient funds: 102 payments, 103 cases, ${formatAmount(100000, 'INR')} and ${formatAmount(55, 'USD')}`), reasons.answer);
    assert.ok(reasons.answer.includes(`3. Card expired: 2 payments, 4 cases, ${formatAmount(52000, 'INR')} (1 recovered, ${formatAmount(50000, 'INR')})`), reasons.answer);
    assert.match(reasons.answer, /4\. Unknown \(not recorded\): 2 payments, 2 cases/);
    assert.match(reasons.answer, /not added together/);
    assert.ok(!reasons.answer.includes('1,00,055') && !reasons.answer.includes('100,055'), 'currencies never summed');

    const overview = await ask(A, 'Give me an overview');
    assert.match(overview.answer, /4 cases blocked, 2 cases awaiting review/);
  });

  it('keeps tenants apart', async () => {
    const sB = await getDashboardSummary({ merchantId: B.merchant.id });
    assert.strictEqual(sB.blocked.cases, 1);
    assert.deepStrictEqual(sB.humanReview.cases, { routed: 1, total: 2, rate: 50 });
    assert.deepStrictEqual(sB.failureReasons.map((x) => [x.reason, x.payments, x.cases]), [['insufficient_funds', 1, 2]]);

    const sA = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.ok(!JSON.stringify(sA).includes('777777'));
    const res = await ask(A, 'What are the most common failure reasons?');
    assert.ok(!res.answer.includes(formatAmount(777777, 'INR')));
    const resB = await ask(B, 'How many cases were blocked?');
    assert.match(resB.answer, /\*\*1 case\*\* of 2/);
  });
});
