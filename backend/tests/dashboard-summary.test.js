/**
 * Dashboard count consistency: GET /api/dashboard/summary and the paged review queue.
 *
 * Seeds one merchant with 116 cases on 110 payments (more than the 100 the dashboard used to
 * count from), including several cases per payment, stale pending cases on recovered/abandoned
 * payments and duplicate pending cases, plus a second merchant whose data must never leak in.
 * Seed data lives in throwaway test merchants only.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import express from 'express';
import axios from 'axios';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision, getRecentDecisions } from '../db/queries/decisions.queries.js';
import { getDashboardSummary } from '../db/queries/dashboard.queries.js';
import dashboardRoutes from '../api/routes/dashboard.routes.js';
import decisionsRoutes from '../api/routes/decisions.routes.js';
import { errorHandler } from '../api/middleware/error.middleware.js';
import { closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
// The frontend's own classification, so backend SQL and UI are checked against one definition.
import { outcomeGroup, isAwaitingReview, countByOutcome } from '../../frontend/src/lib/format.js';

const GUARD = { executed: 'ALLOW', blocked: 'BLOCK', pending_review: 'REQUIRE_APPROVAL', superseded: 'REQUIRE_APPROVAL', rejected: 'REQUIRE_APPROVAL' };

async function seedPayment(merchantId, customerId, { amount, txStatus, cases }) {
  const tx = await createTransaction({
    merchantId, customerId, amount, currency: 'INR', paymentMethod: 'card', status: txStatus, failureReason: 'insufficient_funds',
  });
  const ids = [];
  for (const status of cases) {
    const d = await createDecision({
      transactionId: tx.id,
      recommendedAction: status === 'executed' ? 'send_recovery_message' : 'attempt_recovery',
      guardrailResult: GUARD[status],
      status,
      reasoning: `seed ${status}`,
    });
    ids.push(d.id);
  }
  return { tx, ids };
}

async function seedMany(merchantId, customerId, n, spec) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await seedPayment(merchantId, customerId, spec));
  return out;
}

describe('Dashboard summary: complete-dataset counts, one classification, revenue per payment', () => {
  let A, B, tokenA, tokenB, server, BASE;
  const seeded = {};

  before(async () => {
    A = await createTestMerchant('Summary A');
    B = await createTestMerchant('Summary B');
    tokenA = (await createTestUser({ merchantId: A.id, role: 'viewer' }).catch(() => createTestUser({ merchantId: A.id }))).token;
    tokenB = (await createTestUser({ merchantId: B.id })).token;
    const custA = await findOrCreateCustomer({ merchantId: A.id, name: 'Summary Customer A', email: `sum.a.${crypto.randomUUID().slice(0, 8)}@example.com` });
    const custB = await findOrCreateCustomer({ merchantId: B.id, name: 'Summary Customer B', email: `sum.b.${crypto.randomUUID().slice(0, 8)}@example.com` });
    const a = (spec) => seedPayment(A.id, custA.id, spec);

    // ---- Merchant A: 116 cases on 110 payments ----
    await seedMany(A.id, custA.id, 40, { amount: 1000, txStatus: 'failed', cases: ['executed'] });     // in progress
    await seedMany(A.id, custA.id, 30, { amount: 2000, txStatus: 'recovered', cases: ['executed'] });  // recovered
    seeded.recoveredMulti = await a({ amount: 50000, txStatus: 'recovered', cases: ['executed', 'blocked', 'superseded'] });
    seeded.recoveredStale = await a({ amount: 7000, txStatus: 'recovered', cases: ['executed', 'pending_review'] });
    seeded.abandonedStale = await a({ amount: 3000, txStatus: 'abandoned', cases: ['executed', 'pending_review'] });
    seeded.duplicatePending = await a({ amount: 65000, txStatus: 'failed', cases: ['pending_review', 'pending_review'] });
    await seedMany(A.id, custA.id, 20, { amount: 60000, txStatus: 'failed', cases: ['pending_review'] }); // awaiting review
    seeded.mixed = await a({ amount: 9000, txStatus: 'failed', cases: ['pending_review', 'blocked'] });
    await seedMany(A.id, custA.id, 10, { amount: 500, txStatus: 'failed', cases: ['blocked'] });        // stopped
    await seedMany(A.id, custA.id, 5, { amount: 1500, txStatus: 'failed', cases: ['rejected'] });      // in progress

    // ---- Merchant B: must never appear in A's figures ----
    seeded.b = [
      await seedPayment(B.id, custB.id, { amount: 999999, txStatus: 'recovered', cases: ['executed', 'executed'] }),
      await seedPayment(B.id, custB.id, { amount: 70000, txStatus: 'failed', cases: ['pending_review'] }),
      await seedPayment(B.id, custB.id, { amount: 800, txStatus: 'abandoned', cases: ['pending_review'] }),
    ];

    const app = express();
    app.use(express.json());
    app.use('/api/dashboard', dashboardRoutes);
    app.use('/api/decisions', decisionsRoutes);
    app.use(errorHandler);
    await new Promise((resolve) => { server = app.listen(0, () => { BASE = `http://localhost:${server.address().port}`; resolve(); }); });
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('counts the complete dataset (116 cases > 100) with cases and unique payments separate', async () => {
    const s = await getDashboardSummary({ merchantId: A.id });
    assert.deepStrictEqual(s.cases, { total: 116, uniquePayments: 110 });
    assert.deepStrictEqual(s.payments, { total: 110, recovered: 32, closed: 1, open: 77 });
  });

  it('pending review: duplicates count as cases but once as a payment; pending rows on settled payments never count', async () => {
    const s = await getDashboardSummary({ merchantId: A.id });
    // 20 single + 2 duplicates + 1 mixed = 23 cases on 22 payments.
    assert.deepStrictEqual(s.pendingReview, { cases: 23, payments: 22, staleCasesOnSettledPayments: 2 });
  });

  it('outcome breakdown: every case in exactly one group, matching the frontend classification', async () => {
    const s = await getDashboardSummary({ merchantId: A.id });
    assert.deepStrictEqual(s.outcomes, { recovered: 35, progress: 45, review: 23, stopped: 11, closed: 2 });
    assert.strictEqual(Object.values(s.outcomes).reduce((x, y) => x + y, 0), s.cases.total);

    // Same rows, classified by the UI's outcomeGroup(): identical counts per group.
    const rows = await getRecentDecisions(1000, { merchantId: A.id });
    assert.strictEqual(rows.length, 116);
    const ui = countByOutcome(rows);
    for (const g of Object.keys(s.outcomes)) assert.strictEqual(ui[g], s.outcomes[g], `group ${g}`);
    assert.strictEqual(rows.filter((r) => isAwaitingReview(r.decision, r.transaction)).length, s.pendingReview.cases);

    // The stale pending cases are recovered / closed, never "review".
    const byId = new Map(rows.map((r) => [r.decision.id, r]));
    const stale1 = byId.get(seeded.recoveredStale.ids[1]);
    const stale2 = byId.get(seeded.abandonedStale.ids[1]);
    assert.strictEqual(outcomeGroup(stale1.decision, stale1.transaction), 'recovered');
    assert.strictEqual(outcomeGroup(stale2.decision, stale2.transaction), 'closed');
  });

  it('recovered revenue is counted once per payment, never per case', async () => {
    const s = await getDashboardSummary({ merchantId: A.id });
    // 30 x 2,000 + 50,000 (3 cases) + 7,000 (2 cases).
    assert.strictEqual(s.revenue.recovered, 117000);
    assert.strictEqual(s.revenue.recoveredPayments, 32);
    const perCase = (await getRecentDecisions(1000, { merchantId: A.id }))
      .filter((r) => r.transaction.status === 'recovered')
      .reduce((acc, r) => acc + Number(r.transaction.amount), 0);
    assert.strictEqual(perCase, 224000, 'summing per case would double count');
    assert.notStrictEqual(s.revenue.recovered, perCase);

    // Open (not recovered, not abandoned) value, also once per payment: the duplicate-pending
    // payment (65,000, two cases) and the mixed one (9,000, two cases) count once each.
    assert.strictEqual(s.revenue.atRisk, 40 * 1000 + 65000 + 20 * 60000 + 9000 + 10 * 500 + 5 * 1500);
    assert.strictEqual(s.revenue.atRiskPayments, 77);
    assert.strictEqual(s.revenue.currency, 'INR');
    assert.strictEqual(s.revenue.multipleCurrencies, false);
    assert.strictEqual(s.recoveryRate.payments, Math.round((32 / 110) * 1000) / 10);
  });

  it('merchant isolation: each merchant sees only its own figures', async () => {
    const sB = await getDashboardSummary({ merchantId: B.id });
    assert.deepStrictEqual(sB.cases, { total: 4, uniquePayments: 3 });
    assert.deepStrictEqual(sB.pendingReview, { cases: 1, payments: 1, staleCasesOnSettledPayments: 1 });
    assert.strictEqual(sB.revenue.recovered, 999999);

    const sA = await getDashboardSummary({ merchantId: A.id });
    assert.strictEqual(sA.revenue.recovered, 117000, "B's revenue never leaks into A");
    await assert.rejects(() => getDashboardSummary({}), (e) => e.statusCode === 403, 'no unscoped summary');
  });

  it('HTTP: GET /api/dashboard/summary is authenticated and scoped by the token only', async () => {
    const noAuth = await axios.get(`${BASE}/api/dashboard/summary`, { validateStatus: () => true });
    assert.strictEqual(noAuth.status, 401);

    const resA = await axios.get(`${BASE}/api/dashboard/summary`, { headers: bearer(tokenA) });
    assert.strictEqual(resA.status, 200);
    assert.strictEqual(resA.data.success, true);
    assert.strictEqual(resA.data.data.cases.total, 116);

    // A query parameter cannot switch tenants.
    const spoof = await axios.get(`${BASE}/api/dashboard/summary?merchantId=${B.id}`, { headers: bearer(tokenA) });
    assert.strictEqual(spoof.data.data.cases.total, 116);

    const resB = await axios.get(`${BASE}/api/dashboard/summary`, { headers: bearer(tokenB) });
    assert.strictEqual(resB.data.data.cases.total, 4);
  });

  it('review queue: pending=true honours limit/offset, reports the full total, and agrees with the summary', async () => {
    const summary = (await axios.get(`${BASE}/api/dashboard/summary`, { headers: bearer(tokenA) })).data.data;
    const page = (offset) => axios.get(`${BASE}/api/decisions?pending=true&limit=10&offset=${offset}`, { headers: bearer(tokenA) }).then((r) => r.data);

    const [p0, p1, p2] = [await page(0), await page(10), await page(20)];
    assert.deepStrictEqual([p0.count, p1.count, p2.count], [10, 10, 3]);
    assert.ok([p0, p1, p2].every((p) => p.total === 23 && p.limit === 10));
    assert.strictEqual(p0.total, summary.pendingReview.cases, 'queue total = dashboard pending review cases');

    const ids = [...p0.data, ...p1.data, ...p2.data].map((r) => r.decision.id);
    assert.strictEqual(new Set(ids).size, 23, 'pages neither overlap nor skip');
    const all = [...p0.data, ...p1.data, ...p2.data];
    assert.ok(all.every((r) => isAwaitingReview(r.decision, r.transaction)), 'only cases a reviewer can act on');
    assert.ok(!ids.includes(seeded.recoveredStale.ids[1]) && !ids.includes(seeded.abandonedStale.ids[1]), 'stale pending rows excluded');
    assert.ok(!ids.includes(seeded.b[1].ids[0]), "merchant B's pending case never appears");

    // Without limit: the original behaviour (whole queue), now with total.
    const full = (await axios.get(`${BASE}/api/decisions?pending=true`, { headers: bearer(tokenA) })).data;
    assert.strictEqual(full.count, 23);
    assert.strictEqual(full.total, 23);
    assert.strictEqual(full.limit, undefined);

    // Garbage paging input is clamped, never passed to SQL.
    const junk = (await axios.get(`${BASE}/api/decisions?pending=true&limit=abc&offset=-5`, { headers: bearer(tokenA) })).data;
    assert.strictEqual(junk.offset, 0);
    assert.strictEqual(junk.count, 23);
  });
});
