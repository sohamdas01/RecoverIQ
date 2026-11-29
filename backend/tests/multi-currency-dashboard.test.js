/**
 * Multi-currency dashboard headline metrics (Recovered revenue, Still at risk).
 *
 * The dashboard shows these per currency from GET /api/dashboard/summary `revenue.byCurrency`
 * (frontend/src/lib/currency-metrics.js); Ask RecoverIQ answers from the same summary. This file
 * checks the money rules on real rows and that the dashboard view and Ask print the same figures.
 *
 * Merchant A: INR, USD and EUR. Several cases on one payment (recovered and open), a closed
 * payment, fractional amounts, a currency with nothing recovered, and a payment with no case.
 * Merchant B: INR only, distinctive amounts that must never appear in A's figures.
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
import { createDecision } from '../db/queries/decisions.queries.js';
import { getDashboardSummary } from '../db/queries/dashboard.queries.js';
import { formatAmount } from '../services/ask/analytics.service.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';
import { formatAmount as uiFormatAmount } from '../../frontend/src/lib/format.js';
import { revenueByCurrency } from '../../frontend/src/lib/currency-metrics.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const ALLOW = (status = 'executed') => ({ status, guardrail: 'ALLOW' });
const REVIEW = (status) => ({ status, guardrail: 'REQUIRE_APPROVAL' });
const BLOCK = { status: 'blocked', guardrail: 'BLOCK' };

async function seedTenant(label) {
  const merchant = await createTestMerchant(`Currency ${label}`);
  const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
  const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Asha ${label} ${uniq()}`, email: `cur.${label}.${uniq()}@example.com` });
  const payment = async ({ amount, currency = 'INR', txStatus = 'failed', cases = [] }) => {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount, currency, paymentMethod: 'card', status: txStatus, failureReason: 'insufficient_funds',
    });
    for (const c of cases) {
      await createDecision({
        transactionId: tx.id, recommendedAction: 'attempt_recovery', guardrailResult: c.guardrail, status: c.status, reasoning: `seed ${c.status}`, mlScore: 0.5,
      });
    }
    return tx;
  };
  return { merchant, admin, payment };
}

// The rows the dashboard renders, reduced to what a reader sees.
const view = (summary) => revenueByCurrency(summary).map((r) => ({
  currency: r.currency, recovered: r.recovered, recoveredNote: r.recoveredNote, atRisk: r.atRisk, atRiskNote: r.atRiskNote,
}));

describe('Multi-currency dashboard metrics: per currency, once per payment, same figures as Ask RecoverIQ', () => {
  let server, http, A, B;
  let originalPost;

  const ask = (t, question) =>
    http.post('/api/admin/recovery-cases/ask', { question }, { headers: bearer(t.admin.token) }).then((r) => {
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      return r.data.data;
    });
  const apiSummary = (t) =>
    http.get('/api/dashboard/summary', { headers: bearer(t.admin.token) }).then((r) => {
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      return r.data.data;
    });

  before(async () => {
    originalPost = axios.post;
    axios.post = async () => { const e = new Error('genai offline (test stub)'); e.code = 'ECONNREFUSED'; throw e; };

    A = await seedTenant('A');
    // INR: 5 payments, 8 cases.
    await A.payment({ amount: 12500.5, txStatus: 'recovered', cases: [ALLOW('failed'), BLOCK, ALLOW()] }); // 3 cases, counted once
    await A.payment({ amount: 7500, txStatus: 'recovered', cases: [ALLOW()] });
    await A.payment({ amount: 3000, cases: [ALLOW('failed'), REVIEW('pending_review')] }); // open, 2 cases, counted once
    await A.payment({ amount: 1000.25, cases: [ALLOW('pending')] });
    await A.payment({ amount: 900, txStatus: 'abandoned', cases: [ALLOW('failed')] }); // closed: neither recovered nor at risk
    await A.payment({ amount: 99999, cases: [] }); // no case: outside the summary's dataset
    // USD: 2 payments, 4 cases.
    await A.payment({ amount: 40, currency: 'USD', txStatus: 'recovered', cases: [ALLOW('failed'), ALLOW()] });
    await A.payment({ amount: 15.75, currency: 'USD', cases: [ALLOW('failed'), ALLOW('pending')] });
    // EUR: nothing recovered yet.
    await A.payment({ amount: 60, currency: 'EUR', cases: [ALLOW('pending')] });

    B = await seedTenant('B');
    await B.payment({ amount: 777777, txStatus: 'recovered', cases: [ALLOW('failed'), ALLOW()] });
    await B.payment({ amount: 123456, cases: [ALLOW('pending')] });

    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
  });

  after(async () => {
    axios.post = originalPost;
    for (const t of [A, B].filter(Boolean)) {
      await http?.post('/api/admin/recovery-cases/ask/history/clear', {}, { headers: bearer(t.admin.token) }).catch(() => {});
    }
    if (server) await new Promise((r) => server.close(r));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('summary: one row per currency, each payment once, multiple cases not multiplied', async () => {
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.deepStrictEqual(s.cases, { total: 13, uniquePayments: 8 }, 'the payment without a case is excluded');
    assert.deepStrictEqual(s.revenue.byCurrency, [
      { currency: 'INR', payments: 5, recoveredPayments: 2, recoveredAmount: 20000.5, openPayments: 2, openAmount: 4000.25, closedPayments: 1, closedAmount: 900 },
      { currency: 'USD', payments: 2, recoveredPayments: 1, recoveredAmount: 40, openPayments: 1, openAmount: 15.75, closedPayments: 0, closedAmount: 0 },
      { currency: 'EUR', payments: 1, recoveredPayments: 0, recoveredAmount: 0, openPayments: 1, openAmount: 60, closedPayments: 0, closedAmount: 0 },
    ]);
    // Recovered payments: 3 (not 6 recovered-payment cases' worth); at-risk payments: 4 (not 7 cases).
    assert.strictEqual(s.payments.recovered, 3);
    assert.strictEqual(s.payments.open, 4);
    assert.strictEqual(s.revenue.multipleCurrencies, true);
  });

  it('dashboard view: every currency separately, exact amounts, zero rows kept, nothing combined', async () => {
    const api = await apiSummary(A);
    const direct = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.deepStrictEqual(api.revenue, direct.revenue, 'the endpoint returns the authoritative summary');

    assert.deepStrictEqual(view(api), [
      { currency: 'INR', recovered: formatAmount(20000.5, 'INR'), recoveredNote: '2 payments recovered', atRisk: formatAmount(4000.25, 'INR'), atRiskNote: '2 payments open' },
      { currency: 'USD', recovered: formatAmount(40, 'USD'), recoveredNote: '1 payment recovered', atRisk: formatAmount(15.75, 'USD'), atRiskNote: '1 payment open' },
      { currency: 'EUR', recovered: formatAmount(0, 'EUR'), recoveredNote: 'None recovered yet', atRisk: formatAmount(60, 'EUR'), atRiskNote: '1 payment open' },
    ]);
    const rendered = JSON.stringify(view(api));
    // No cross-currency sums anywhere (20,000.5 + 40 = 20,040.5; 4,000.25 + 15.75 + 60 = 4,076).
    for (const combined of ['20,040', '20040', '4,076', '4076', '4,016', '4016']) assert.ok(!rendered.includes(combined), combined);
    assert.ok(!rendered.includes('99,999'), 'payment without a case never shown');
  });

  it('Ask RecoverIQ prints the same per-currency figures as the dashboard', async () => {
    const rows = revenueByCurrency(await apiSummary(A));

    const rev = await ask(A, 'How much revenue was recovered?');
    for (const r of rows) assert.ok(rev.answer.includes(r.recovered), `${r.currency} recovered ${r.recovered} in: ${rev.answer}`);
    assert.match(rev.answer, /from 3 recovered payments/);
    assert.match(rev.answer, /not added together/);

    const risk = await ask(A, 'How much is still at risk?');
    for (const r of rows) assert.ok(risk.answer.includes(r.atRisk), `${r.currency} at risk ${r.atRisk} in: ${risk.answer}`);
    assert.match(risk.answer, /across 4 payments awaiting recovery/);
    assert.match(risk.answer, /not added together/);
  });

  it('formatting: dashboard and Ask use identical amount formatting', () => {
    const values = [0, 1, 40, 15.75, 900, 1000.25, 20000.5, 777777, 12345678.9];
    for (const currency of ['INR', 'USD', 'EUR', 'GBP', 'JPY']) {
      for (const v of values) assert.strictEqual(uiFormatAmount(v, currency), formatAmount(v, currency), `${currency} ${v}`);
    }
  });

  it('INR-only merchant: a single headline row; tenants kept apart', async () => {
    const b = await apiSummary(B);
    assert.deepStrictEqual(b.revenue.byCurrency, [
      { currency: 'INR', payments: 2, recoveredPayments: 1, recoveredAmount: 777777, openPayments: 1, openAmount: 123456, closedPayments: 0, closedAmount: 0 },
    ]);
    assert.strictEqual(b.revenue.multipleCurrencies, false);
    assert.deepStrictEqual(view(b), [
      { currency: 'INR', recovered: formatAmount(777777, 'INR'), recoveredNote: '1 payment recovered', atRisk: formatAmount(123456, 'INR'), atRiskNote: '1 payment open' },
    ]);
    const revB = await ask(B, 'How much revenue was recovered?');
    assert.ok(revB.answer.includes(formatAmount(777777, 'INR')));
    assert.doesNotMatch(revB.answer, /not added together/, 'no multi-currency note for one currency');
    assert.ok(!revB.answer.includes(formatAmount(20000.5, 'INR')) && !revB.answer.includes(formatAmount(40, 'USD')), 'none of A’s money');

    const a = await apiSummary(A);
    const aText = JSON.stringify([a.revenue, view(a)]);
    for (const leak of ['777777', '123456', formatAmount(777777, 'INR'), formatAmount(123456, 'INR')]) assert.ok(!aText.includes(leak), leak);
    const revA = await ask(A, 'How much revenue was recovered?');
    assert.ok(!revA.answer.includes(formatAmount(777777, 'INR')));
  });
});
