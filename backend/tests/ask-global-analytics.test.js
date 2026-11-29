/**
 * Ask RecoverIQ global analytics accuracy.
 *
 * QA found "How much revenue was recovered?" answered from a recent window (₹5,998 from 10 cases)
 * while the dashboard showed far more, and "Why was the latest case blocked?" answered generically.
 * These tests pin the fixes:
 *  - global numbers equal GET /api/dashboard/summary (complete dataset, money once per payment,
 *    cases vs unique payments kept apart, currencies never added together);
 *  - "latest blocked case" is the real newest blocked case in ALL records, named in the answer;
 *  - no evidence -> the answer says so; nothing is invented.
 *
 * The GenAI HTTP call is stubbed offline so the backend's own grounded path is what is tested
 * (genai-service/tests/test_ask_engine.py covers the Python engine with the same rules).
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
import { getDashboardSummary } from '../db/queries/dashboard.queries.js';
import { formatAmount } from '../services/ask/analytics.service.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);

async function seedMerchant(label) {
  const merchant = await createTestMerchant(`AskGlobal ${label}`);
  const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Asha ${label} ${uniq()}`, email: `askg.${label}.${uniq()}@example.com` });
  const payment = async ({ amount, txStatus, currency = 'INR', cases }) => {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount, currency, paymentMethod: 'card', status: txStatus, failureReason: 'insufficient_funds',
    });
    const ids = [];
    for (const c of cases) {
      const d = await createDecision({
        transactionId: tx.id,
        recommendedAction: c.action || 'send_recovery_message',
        guardrailResult: c.guardrail,
        status: c.status,
        reasoning: c.reasoning || `Seeded ${c.status}`,
        mlScore: 0.5,
        agentAnalystResponse: c.analysis || {},
      });
      ids.push(d.id);
    }
    return { tx, ids };
  };
  return { merchant, admin, customer, payment };
}

const executed = { status: 'executed', guardrail: 'ALLOW' };
const pending = { status: 'pending_review', guardrail: 'REQUIRE_APPROVAL', action: 'attempt_recovery' };

describe('Ask RecoverIQ: global analytics match the dashboard summary; case questions name the real case', () => {
  let server, http, A, B, C, D;
  let originalPost;
  const seeded = {};

  const ask = (t, question, extra = {}) =>
    http.post('/api/admin/recovery-cases/ask', { question, ...extra }, { headers: bearer(t.admin.token) }).then((r) => {
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      return r.data.data;
    });

  before(async () => {
    // GenAI offline: exercise the backend's deterministic grounded path.
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('genai offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };

    // ---- A: 107 cases on 105 payments; its ONLY blocked case is the oldest one ----
    A = await seedMerchant('A');
    seeded.blocked = await A.payment({
      amount: 4321, txStatus: 'failed',
      cases: [{
        status: 'blocked', guardrail: 'BLOCK', action: 'attempt_recovery', reasoning: 'Fraud risk score above the hard limit',
        analysis: { ruleId: 'RULE_HIGH_RISK_FRAUD', appliedRules: ['RULE_HIGH_RISK_FRAUD'], reasons: ['Fraud risk 0.93 exceeds the 0.85 hard limit'] },
      }],
    });
    for (let i = 0; i < 60; i++) await A.payment({ amount: 1000, txStatus: 'recovered', cases: [executed] });
    seeded.multi = await A.payment({ amount: 50000, txStatus: 'recovered', cases: [executed, executed, { status: 'superseded', guardrail: 'REQUIRE_APPROVAL' }] });
    for (let i = 0; i < 40; i++) await A.payment({ amount: 200, txStatus: 'failed', cases: [executed] });
    for (let i = 0; i < 3; i++) await A.payment({ amount: 60000, txStatus: 'failed', cases: [pending] });

    // ---- B: another tenant with a distinctive amount ----
    B = await seedMerchant('B');
    await B.payment({ amount: 777777, txStatus: 'recovered', cases: [executed] });
    await B.payment({ amount: 5555, txStatus: 'failed', cases: [{ status: 'blocked', guardrail: 'BLOCK' }] });

    // ---- C: two currencies ----
    C = await seedMerchant('C');
    await C.payment({ amount: 1000, txStatus: 'recovered', currency: 'INR', cases: [executed] });
    await C.payment({ amount: 40, txStatus: 'recovered', currency: 'USD', cases: [executed, executed] });
    await C.payment({ amount: 15, txStatus: 'failed', currency: 'USD', cases: [executed] });

    // ---- D: no cases at all ----
    D = await seedMerchant('D');

    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
  });

  after(async () => {
    axios.post = originalPost;
    for (const t of [A, B, C, D].filter(Boolean)) {
      await http.post('/api/admin/recovery-cases/ask/history/clear', {}, { headers: bearer(t.admin.token) }).catch(() => {});
    }
    if (server) await new Promise((r) => server.close(r));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('recovered revenue equals the dashboard summary, once per payment, over more than 100 records', async () => {
    const summary = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.strictEqual(summary.cases.total, 107);
    assert.strictEqual(summary.cases.uniquePayments, 105);
    assert.strictEqual(summary.revenue.recovered, 110000, '60 x 1,000 + 50,000 once, not three times');

    const res = await ask(A, 'How much revenue was recovered?');
    assert.strictEqual(res.route, 'analytics');
    assert.ok(res.answer.includes(formatAmount(summary.revenue.recovered, 'INR')), res.answer);
    assert.match(res.answer, /61 recovered payments/);
    assert.match(res.answer, /105 failed payments and 107 cases evaluated/);
    assert.ok(!res.answer.includes(formatAmount(210000, 'INR')), 'never summed per case');

    const ev = res.evidence.find((e) => e.ruleId === 'dashboard_summary');
    assert.ok(ev, 'cites the dashboard summary');
    assert.ok(!Number.isNaN(Date.parse(ev.generatedAt)) && ev.timestamp === ev.generatedAt, 'carries the generated timestamp');
    assert.match(ev.detail, /complete dataset/);
  });

  it('answers the other global questions from the same complete figures', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });

    const unique = await ask(A, 'How many unique payments were recovered?');
    assert.match(unique.answer, new RegExp(`${s.payments.recovered} recovered payments`));
    assert.match(unique.answer, new RegExp(`${s.outcomes.recovered} cases belong to those payments`));

    const cases = await ask(A, 'How many cases were evaluated?');
    assert.strictEqual(cases.metric, 'cases_evaluated');
    assert.match(cases.answer, /\*\*107 cases\*\* were evaluated/);
    assert.match(cases.answer, /105 unique payments/);

    const open = await ask(A, 'How many payments are awaiting recovery?');
    assert.strictEqual(open.metric, 'at_risk');
    assert.match(open.answer, new RegExp(`${s.payments.open} payments awaiting recovery`));
    assert.ok(open.answer.includes(formatAmount(s.revenue.atRisk, 'INR')), open.answer);

    const rate = await ask(A, 'What is the overall recovery rate?');
    assert.strictEqual(rate.metric, 'recovery_rate');
    assert.ok(rate.answer.includes(`**${s.recoveryRate.payments}%**`), rate.answer);

    const outcomes = await ask(A, 'What are the most common recovery outcomes?');
    assert.strictEqual(outcomes.metric, 'recovery_outcomes');
    assert.match(outcomes.answer, /1\. Recovered: 63 cases/);
    assert.match(outcomes.answer, /In progress: 40 cases/);
    assert.match(outcomes.answer, /Needs review: 3 cases/);
    assert.match(outcomes.answer, /Blocked: 1 case/);

    const review = await ask(A, 'How many cases need review?');
    assert.match(review.answer, /\*\*3 cases\*\* are waiting for a reviewer right now, on 3 unique payments/);
  });

  it('never adds different currencies into one total', async () => {
    const res = await ask(C, 'How much revenue was recovered?');
    assert.ok(res.answer.includes(formatAmount(1000, 'INR')), res.answer);
    assert.ok(res.answer.includes(formatAmount(40, 'USD')), res.answer);
    assert.match(res.answer, /not added together/);
    assert.ok(!res.answer.includes('1,040'), 'no cross-currency sum');
    assert.match(res.answer, /2 recovered payments/);
    const risk = await ask(C, 'How much is still at risk?');
    assert.ok(risk.answer.includes(formatAmount(15, 'USD')), risk.answer);
  });

  it('keeps tenants apart', async () => {
    const res = await ask(A, 'How much revenue was recovered?');
    assert.ok(!JSON.stringify(res).includes('7,77,777'));
    const resB = await ask(B, 'How much revenue was recovered?');
    assert.ok(resB.answer.includes(formatAmount(777777, 'INR')));
    assert.ok(!resB.answer.includes(formatAmount(110000, 'INR')));

    // B's "latest blocked case" is B's own, never A's.
    const whyB = await ask(B, 'Why was the latest case blocked?');
    assert.notStrictEqual(whyB.caseId, seeded.blocked.ids[0]);
  });

  it('"Why was the latest case blocked?" names the real newest blocked case from ALL records', async () => {
    const blockedId = seeded.blocked.ids[0];
    const recent100 = (await getRecentDecisions(100, { merchantId: A.merchant.id })).map((r) => r.decision.id);
    assert.ok(!recent100.includes(blockedId), 'the blocked case is older than the latest 100 cases');

    const res = await ask(A, 'Why was the latest case blocked?');
    assert.strictEqual(res.route, 'explanatory');
    assert.strictEqual(res.isGrounded, true);
    assert.strictEqual(res.caseId, blockedId, 'answer is about that exact case');
    assert.ok(res.answer.includes(`case ${blockedId.slice(0, 8)}`), res.answer);
    assert.ok(res.answer.includes(formatAmount(4321, 'INR')), res.answer);
    assert.match(res.answer, /RULE_HIGH_RISK_FRAUD/);
    assert.match(res.answer, /Fraud risk 0\.93 exceeds the 0\.85 hard limit/);
    assert.ok(res.evidence.every((e) => e.caseId === blockedId), 'every citation is that case');
    assert.ok(!/across all|cases on .* unique payments/i.test(res.answer), 'not an aggregate summary');
  });

  it('a selected case that was not blocked is not described as blocked', async () => {
    const caseId = seeded.multi.ids[0];
    const res = await ask(A, 'Why was this case blocked?', { caseId });
    assert.strictEqual(res.caseId, caseId);
    assert.match(res.answer, /was not blocked/);
    assert.match(res.answer, /\*\*ALLOW\*\*/);
  });

  it('says so when there is no evidence, and invents no revenue or case ids', async () => {
    const why = await ask(D, 'Why was the latest case blocked?');
    assert.strictEqual(why.isGrounded, false);
    assert.match(why.answer, /could not find any case that was blocked/);
    assert.deepStrictEqual(why.evidence, []);
    assert.strictEqual(why.caseId, null);

    const held = await ask(D, 'Why does the latest held case need approval?');
    assert.strictEqual(held.isGrounded, false);
    assert.match(held.answer, /held for review/);

    const rev = await ask(D, 'How much revenue was recovered?');
    assert.ok(rev.answer.includes(formatAmount(0, 'INR')), rev.answer);
    assert.match(rev.answer, /0 recovered payments/);
    assert.match(rev.answer, /0 cases evaluated/);

    // Every case id A's answers cite belongs to A.
    const own = new Set((await getRecentDecisions(1000, { merchantId: A.merchant.id })).map((r) => r.decision.id));
    for (const q of ['Why was the latest case blocked?', 'How much revenue was recovered?', 'Why does the latest held case need approval?']) {
      const r = await ask(A, q);
      for (const e of r.evidence) if (e.caseId) assert.ok(own.has(e.caseId), `${q}: cited ${e.caseId}`);
      if (r.caseId) assert.ok(own.has(r.caseId));
    }
  });
});
