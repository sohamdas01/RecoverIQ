/**
 * Ask RecoverIQ: query routing (#30) and multi-turn chat memory (#31).
 *
 * Seeds two merchants with known payments and decisions, then checks that:
 *  - analytical questions are answered from read-only SQL with exact database figures,
 *  - explanatory questions go to the decision-trail pipeline,
 *  - follow-ups use the saved conversation, which survives a "reload",
 *  - history and figures never cross merchants or users,
 *  - bad input, SQL-injection attempts and writes are refused.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import axios from 'axios';
import { createApp } from '../app.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { runReadOnlyStatement, runAnalyticsQuery } from '../db/queries/analytics.queries.js';
import { routeQuestion, parsePeriod } from '../services/ask/query-router.js';
import { formatAmount } from '../services/ask/analytics.service.js';
import { sessionKey } from '../services/ask/chat-memory.service.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomBytes(4).toString('hex');

describe('Ask RecoverIQ: query router (#30)', () => {
  const route = (question, extra = {}) => routeQuestion({ question, ...extra });

  it('sends numbers questions to analytics with the right metric', () => {
    const cases = [
      ['How much revenue was recovered?', 'revenue_recovered'],
      ['How many payments failed?', 'failed_payments'],
      ['What is the recovery rate?', 'recovery_rate'],
      ['How many cases need human review?', 'pending_review'],
      ['How many cases were blocked this month?', 'blocked'],
      ['What are the most common failure reasons?', 'top_failure_reasons'],
      ['How much is still at risk?', 'at_risk'],
      ['What percentage of cases went to human review?', 'human_review_rate'],
      ['What is the current recovery status summary?', 'overview'],
    ];
    for (const [q, metric] of cases) {
      const r = route(q);
      assert.strictEqual(r.route, 'analytics', q);
      assert.strictEqual(r.metric, metric, q);
    }
  });

  it('sends why/explain questions to the explanatory pipeline', () => {
    for (const q of [
      'Why was this payment blocked?',
      'Why did the agent choose scheduled retry?',
      'Explain this recovery decision.',
      'Why does the latest held case need approval?',
      'Which playbook was retrieved?',
    ]) {
      assert.strictEqual(route(q).route, 'explanatory', q);
    }
  });

  it('marks unrelated questions unsupported instead of guessing', () => {
    for (const q of ['hello', 'Write me a poem about cats', 'What is the capital of France?']) {
      assert.strictEqual(route(q).route, 'unsupported', q);
    }
  });

  it('parses time windows', () => {
    const now = new Date('2026-11-12T12:00:00Z');
    assert.strictEqual(parsePeriod('how many failed today', now).label, 'today');
    assert.strictEqual(parsePeriod('revenue in the last 14 days', now).label, 'in the last 14 days');
    assert.strictEqual(parsePeriod('blocked this week', now).label, 'in the last 7 days');
    assert.strictEqual(parsePeriod('total revenue', now), null);
  });

  it('carries the metric into a short analytic follow-up', () => {
    const history = [
      { role: 'user', text: 'How many payments failed?' },
      { role: 'assistant', route: 'analytics', metric: 'failed_payments', period: null },
    ];
    const r = route('What about today?', { history });
    assert.strictEqual(r.route, 'analytics');
    assert.strictEqual(r.metric, 'failed_payments');
    assert.strictEqual(r.period.label, 'today');
    assert.strictEqual(r.usedHistory, true);
  });

  it('resolves "it" to the case the conversation was about', () => {
    const history = [
      { role: 'user', text: 'Why was this payment blocked?', caseId: 'case-123' },
      { role: 'assistant', route: 'explanatory', caseId: 'case-123' },
    ];
    const r = route('What did the agent recommend for it?', { history });
    assert.strictEqual(r.route, 'explanatory');
    assert.strictEqual(r.caseId, 'case-123');
    assert.strictEqual(r.usedHistory, true);
  });

  it('turns a bare "why?" after a blocked count into an explanation of the latest blocked case', () => {
    const history = [{ role: 'assistant', route: 'analytics', metric: 'blocked', period: null }];
    const r = route('Why?', { history });
    assert.strictEqual(r.route, 'explanatory');
    assert.strictEqual(r.effectiveQuestion, 'Why was the latest case blocked?');
  });
});

describe('Ask RecoverIQ: SQL analytics, memory and isolation (#30, #31)', () => {
  let server;
  let http;
  const tenant = {};

  // Known data so every figure can be checked exactly.
  async function seedTenant(label, rows) {
    const merchant = await createTestMerchant(`Ask ${label}`);
    const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
    const colleague = await createTestUser({ merchantId: merchant.id, role: 'viewer' });
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Ask customer ${label} ${uniq()}`, email: `ask.${label}.${uniq()}@example.com` });
    const made = [];
    for (const r of rows) {
      const transaction = await createTransaction({
        merchantId: merchant.id,
        customerId: customer.id,
        amount: r.amount,
        currency: 'INR',
        paymentMethod: 'card',
        status: r.txStatus,
        failureReason: r.reason,
        attemptCount: 1,
      });
      const decision = await createDecision({
        transactionId: transaction.id,
        recommendedAction: r.action,
        guardrailResult: r.guardrail,
        reasoning: `Seeded ${r.guardrail} decision for Ask tests`,
        status: r.decisionStatus,
        mlScore: 0.42,
        agentAnalystResponse: {},
      });
      made.push({ transaction, decision });
    }
    return { merchant, admin, colleague, customer, cases: made };
  }

  const ask = (t, body) => http.post('/api/admin/recovery-cases/ask', body, { headers: bearer(t.token) });
  const history = (t, conversationId) => http.get('/api/admin/recovery-cases/ask/history', {
    headers: bearer(t.token), params: conversationId ? { conversationId } : {},
  });

  before(async () => {
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });

    tenant.A = await seedTenant('A', [
      { amount: 1000, txStatus: 'recovered', reason: 'card_expired', action: 'send_recovery_message', guardrail: 'ALLOW', decisionStatus: 'executed' },
      { amount: 2500.5, txStatus: 'failed', reason: 'insufficient_funds', action: 'schedule_retry', guardrail: 'REQUIRE_APPROVAL', decisionStatus: 'pending_review' },
      { amount: 4000, txStatus: 'abandoned', reason: 'high_risk_fraud', action: 'escalate_to_human', guardrail: 'BLOCK', decisionStatus: 'blocked' },
    ]);
    tenant.B = await seedTenant('B', [
      { amount: 99999, txStatus: 'recovered', reason: 'bank_outage', action: 'attempt_recovery', guardrail: 'ALLOW', decisionStatus: 'executed' },
    ]);
  });

  after(async () => {
    // Remove this run's conversations; the seeded payments stay like every other suite's fixtures.
    for (const t of [tenant.A?.admin, tenant.A?.colleague, tenant.B?.admin].filter(Boolean)) {
      await http.post('/api/admin/recovery-cases/ask/history/clear', {}, { headers: bearer(t.token) }).catch(() => {});
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('answers revenue from SQL with the exact database figure', async () => {
    const res = await ask(tenant.A.admin, { question: 'How much revenue was recovered?' });
    assert.strictEqual(res.status, 200);
    const data = res.data.data;
    assert.strictEqual(data.route, 'analytics');
    assert.strictEqual(data.metric, 'revenue_recovered');
    assert.strictEqual(data.isGrounded, true);

    // Independent check straight against the database.
    const { rows } = await pool.query(
      "SELECT COALESCE(SUM(amount) FILTER (WHERE status = 'recovered'), 0)::text AS rev, COUNT(*)::int AS n FROM transactions WHERE merchant_id = $1",
      [tenant.A.merchant.id]
    );
    assert.strictEqual(rows[0].rev, '1000.00');
    assert.ok(data.answer.includes(formatAmount(rows[0].rev, 'INR')), data.answer);
    assert.match(data.answer, /1 recovered payment/);
    assert.match(data.answer, /3 failed payments/);
    assert.match(data.answer, /3 cases evaluated/);
    assert.ok(data.evidence.every((e) => e.stage === 'sql_analytics'));
    // Merchant B's ₹99,999 must not leak into A's numbers.
    assert.ok(!JSON.stringify(res.data).includes('99,999'));
  });

  it('computes the other metrics exactly', async () => {
    const A = tenant.A.admin;
    const failed = (await ask(A, { question: 'How many payments failed?' })).data.data;
    assert.match(failed.answer, /3 payments\*\* failed/);
    assert.ok(failed.answer.includes(formatAmount('7500.50', 'INR')), failed.answer);

    const rate = (await ask(A, { question: 'What is the recovery rate?' })).data.data;
    assert.match(rate.answer, /33\.3%/);

    const review = (await ask(A, { question: 'How many cases need human review?' })).data.data;
    assert.match(review.answer, /\*\*1 case\*\* is waiting for a reviewer/);

    const blocked = (await ask(A, { question: 'How many cases were blocked?' })).data.data;
    assert.match(blocked.answer, /\*\*1 case\*\* of 3/);

    const risk = (await ask(A, { question: 'How much is still at risk?' })).data.data;
    assert.ok(risk.answer.includes('₹2,500.50'), risk.answer);

    const reasons = (await ask(A, { question: 'What are the most common failure reasons?' })).data.data;
    assert.match(reasons.answer, /Insufficient funds: 1 payment/);
  });

  it('matches the analytics query layer to the HTTP answer for merchant B', async () => {
    const [row] = await runAnalyticsQuery('paymentTotals', { merchantId: tenant.B.merchant.id });
    assert.strictEqual(row.recovered_amount, '99999.00');
    const res = await ask(tenant.B.admin, { question: 'How much revenue was recovered?' });
    assert.ok(res.data.data.answer.includes(formatAmount(row.recovered_amount, 'INR')));
  });

  it('routes a why-question about a case to the decision-trail pipeline', async () => {
    const blockedCase = tenant.A.cases[2].decision.id;
    const res = await ask(tenant.A.admin, { question: 'Why was this payment blocked?', caseId: blockedCase });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.data.route, 'explanatory');
    assert.strictEqual(res.data.data.isGrounded, true);
    assert.strictEqual(res.data.data.caseId, blockedCase);
    assert.ok(res.data.data.evidence.some((e) => e.caseId === blockedCase));
  });

  it('answers follow-ups from the saved conversation', async () => {
    const A = tenant.A.admin;
    const first = await ask(A, { question: 'How many payments failed?' });
    assert.strictEqual(first.data.data.route, 'analytics');
    const follow = (await ask(A, { question: 'What about today?' })).data.data;
    assert.strictEqual(follow.route, 'analytics');
    assert.strictEqual(follow.metric, 'failed_payments');
    assert.strictEqual(follow.period, 'today');
    assert.strictEqual(follow.usedHistory, true);

    const heldCase = tenant.A.cases[1].decision.id;
    await ask(A, { question: 'Why did this case require approval?', caseId: heldCase });
    const pronoun = (await ask(A, { question: 'What did the agent recommend for it?' })).data.data;
    assert.strictEqual(pronoun.route, 'explanatory');
    assert.strictEqual(pronoun.caseId, heldCase);
    assert.strictEqual(pronoun.usedHistory, true);
  });

  it('keeps the conversation after a reload, oldest first', async () => {
    // A fresh client with the same login is what a page reload looks like to the API.
    const reloaded = axios.create({ baseURL: http.defaults.baseURL, validateStatus: () => true });
    const res = await reloaded.get('/api/admin/recovery-cases/ask/history', { headers: bearer(tenant.A.admin.token) });
    assert.strictEqual(res.status, 200);
    const msgs = res.data.data;
    assert.ok(msgs.length >= 4);
    assert.strictEqual(msgs[0].role, 'user');
    assert.strictEqual(msgs[0].text, 'How much revenue was recovered?');
    assert.strictEqual(msgs[1].role, 'assistant');
    assert.strictEqual(msgs[1].route, 'analytics');
    assert.ok(msgs[1].evidence.length > 0);
    const texts = msgs.map((m) => m.text);
    assert.ok(texts.includes('What about today?'));
    for (let i = 1; i < msgs.length; i += 1) {
      assert.ok(new Date(msgs[i].createdAt) >= new Date(msgs[i - 1].createdAt));
    }
  });

  it('isolates history by user and by merchant', async () => {
    const colleague = await history(tenant.A.colleague);
    assert.strictEqual(colleague.status, 200);
    assert.deepStrictEqual(colleague.data.data, []);

    const other = await history(tenant.B.admin);
    assert.ok(!JSON.stringify(other.data).includes('What about today?'));

    // B clearing its own history leaves A's untouched.
    await http.post('/api/admin/recovery-cases/ask/history/clear', {}, { headers: bearer(tenant.B.admin.token) });
    const stillThere = await history(tenant.A.admin);
    assert.ok(stillThere.data.data.length >= 4);

    // Keys are derived from the authenticated identity, never from the request.
    assert.notStrictEqual(
      sessionKey({ merchantId: tenant.A.merchant.id, userId: tenant.A.admin.user.id, conversationId: 'default' }),
      sessionKey({ merchantId: tenant.B.merchant.id, userId: tenant.B.admin.user.id, conversationId: 'default' })
    );
  });

  it('never lets one merchant explain another merchant\'s case', async () => {
    const foreign = tenant.B.cases[0].decision.id;
    const res = await ask(tenant.A.admin, { question: 'Why was this payment blocked?', caseId: foreign });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.data.isGrounded, false);
    assert.deepStrictEqual(res.data.data.evidence, []);
    assert.ok(!JSON.stringify(res.data).includes(tenant.B.customer.name));
  });

  it('rejects invalid input and explains unsupported questions', async () => {
    const A = tenant.A.admin;
    assert.strictEqual((await ask(A, { question: '   ' })).status, 400);
    assert.strictEqual((await ask(A, { question: 'x'.repeat(1001) })).status, 400);
    assert.strictEqual((await ask(A, { question: 'How many payments failed?', conversationId: '../other' })).status, 400);
    assert.strictEqual((await ask(A, { question: 'How many payments failed?', caseId: { $ne: 1 } })).status, 400);
    assert.strictEqual((await history(A, 'bad id!')).status, 400);

    const res = await ask(A, { question: 'Write me a poem about cats' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.data.route, 'unsupported');
    assert.strictEqual(res.data.data.isGrounded, false);
    assert.deepStrictEqual(res.data.data.evidence, []);
    assert.match(res.data.data.answer, /How much revenue was recovered/);
  });

  it('treats SQL-injection text as plain words', async () => {
    const before = await pool.query('SELECT COUNT(*)::int AS n FROM transactions WHERE merchant_id = $1', [tenant.A.merchant.id]);
    const res = await ask(tenant.A.admin, { question: "How many payments failed?'; DROP TABLE transactions; --" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.data.route, 'analytics');
    assert.match(res.data.data.answer, /3 payments/);
    const injectedCase = await ask(tenant.A.admin, { question: 'Why was it blocked?', caseId: "' OR '1'='1" });
    assert.strictEqual(injectedCase.status, 200);
    assert.strictEqual(injectedCase.data.data.isGrounded, false);
    const after = await pool.query('SELECT COUNT(*)::int AS n FROM transactions WHERE merchant_id = $1', [tenant.A.merchant.id]);
    assert.strictEqual(after.rows[0].n, before.rows[0].n);
  });

  it('runs analytics in a read-only transaction and only by name', async () => {
    await assert.rejects(
      runReadOnlyStatement("INSERT INTO chat_history (id, session_id, role, content) VALUES ('x', 'x', 'user', 'x')"),
      /read-only/i
    );
    await assert.rejects(runAnalyticsQuery('DROP TABLE transactions'), /Unknown analytics query/);
  });

  it('still requires authentication', async () => {
    assert.strictEqual((await http.get('/api/admin/recovery-cases/ask/history')).status, 401);
    assert.strictEqual((await http.post('/api/admin/recovery-cases/ask', { question: 'How many payments failed?' })).status, 401);
  });
});
