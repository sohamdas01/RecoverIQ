/**
 * Full-dataset case search: GET /api/decisions/search.
 *
 * The Recovery Cases page used to load the latest 100 cases and search / filter / count them in
 * the browser, so older cases could not be found and tab counts covered only those 100. These
 * tests pin the server-side replacement: complete dataset, the same search fields and outcome
 * classification as before, counts that never depend on the page, stable pages without gaps or
 * duplicates, and strict tenant isolation. All data lives in throwaway test merchants.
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
import { containsPattern } from '../db/queries/case-search.queries.js';
import { REASON_LABELS } from '../services/ask/analytics.service.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';
// The page's previous client-side filter, to prove the server keeps its behaviour.
import { filterCases, REASON_LABELS as UI_REASON_LABELS } from '../../frontend/src/lib/format.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const ALLOW = { status: 'executed', guardrail: 'ALLOW' };
const PENDING = { status: 'pending_review', guardrail: 'REQUIRE_APPROVAL' };
const BLOCK = { status: 'blocked', guardrail: 'BLOCK' };

async function seedTenant(label) {
  const merchant = await createTestMerchant(`CaseSearch ${label}`);
  const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
  const customers = new Map();
  const customer = async (name, emailLocal) => {
    const key = `${name}|${emailLocal}`;
    if (!customers.has(key)) {
      customers.set(key, await findOrCreateCustomer({ merchantId: merchant.id, name, email: `${emailLocal}.${uniq()}@example.com` }));
    }
    return customers.get(key);
  };
  const payment = async ({ who, amount = 1000, txStatus = 'failed', reason = 'insufficient_funds', cases }) => {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: who.id, amount, currency: 'INR', paymentMethod: 'card', status: txStatus, failureReason: reason,
    });
    const ids = [];
    for (const c of cases) {
      const d = await createDecision({
        transactionId: tx.id, recommendedAction: 'attempt_recovery', guardrailResult: c.guardrail, status: c.status, reasoning: `seed ${c.status}`, mlScore: 0.5,
      });
      ids.push(d.id);
    }
    return { tx, ids };
  };
  return { merchant, admin, customer, payment };
}

describe('Case search over the complete dataset: fields, filters, counts, pages, tenants', () => {
  let server, http, A, B;
  const seeded = {};

  const search = (t, params = {}) =>
    http.get('/api/decisions/search', { params, headers: bearer(t.admin.token) }).then((r) => {
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      return r.data;
    });
  const allPages = async (t, params, limit = 25) => {
    const first = await search(t, { ...params, limit, offset: 0 });
    const pages = [first];
    for (let offset = limit; offset < first.total; offset += limit) {
      pages.push(await search(t, { ...params, limit, offset, asOf: first.asOf }));
    }
    return pages;
  };

  before(async () => {
    A = await seedTenant('A');
    const zara = await A.customer('Zara Oldfield', 'zara.oldfield');
    const asha = await A.customer('Asha Rao', 'asha.rao');
    const meera = await A.customer('Meera Iyer', 'meera.iyer');
    const kiran = await A.customer('Kiran Shah', 'kiran.shah');
    const odd = await A.customer('100%_Match Ltd', 'odd.chars');

    // Oldest case first: it is outside the latest 100.
    seeded.zara = await A.payment({ who: zara, amount: 4321, reason: 'network_timeout', cases: [BLOCK] });
    for (let i = 0; i < 110; i++) await A.payment({ who: asha, cases: [ALLOW] });
    // One payment, three cases, three outcome groups.
    seeded.multi = await A.payment({ who: meera, amount: 9000, reason: 'card_expired', cases: [ALLOW, PENDING, BLOCK] });
    for (let i = 0; i < 5; i++) await A.payment({ who: kiran, txStatus: 'recovered', reason: 'card_expired', cases: [ALLOW] });
    for (let i = 0; i < 3; i++) await A.payment({ who: kiran, reason: 'high_risk_fraud', cases: [PENDING] });
    for (let i = 0; i < 2; i++) await A.payment({ who: kiran, txStatus: 'abandoned', reason: 'bank_outage', cases: [PENDING] });
    seeded.odd = await A.payment({ who: odd, reason: 'do_not_honor', cases: [ALLOW] });

    B = await seedTenant('B');
    const zaraB = await B.customer('Zara Oldfield', 'zara.b');
    seeded.b = await B.payment({ who: zaraB, amount: 777777, reason: 'network_timeout', cases: [BLOCK, ALLOW] });

    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('no filters: 125 cases (> 100) with tab counts equal to the dashboard summary', async () => {
    const res = await search(A);
    const s = await getDashboardSummary({ merchantId: A.merchant.id });
    assert.strictEqual(res.total, 125);
    assert.strictEqual(res.counts.all, s.cases.total);
    for (const g of ['recovered', 'progress', 'review', 'stopped', 'closed']) assert.strictEqual(res.counts[g], s.outcomes[g], g);
    assert.strictEqual(res.uniquePayments, s.cases.uniquePayments, 'cases and unique payments kept apart');
    assert.strictEqual(res.count, 25, 'default page size');
    assert.ok(!Number.isNaN(Date.parse(res.asOf)));
  });

  it('finds a case older than the latest 100 by every supported field', async () => {
    const caseId = seeded.zara.ids[0];
    const recent = (await getRecentDecisions(100, { merchantId: A.merchant.id })).map((r) => r.decision.id);
    assert.ok(!recent.includes(caseId), 'the case is outside the latest 100');

    for (const q of ['zara', 'OLDFIELD', 'zara.oldfield', caseId.slice(0, 8).toUpperCase(), seeded.zara.tx.id, 'network_timeout', 'Network timeout']) {
      const res = await search(A, { q });
      assert.deepStrictEqual(res.data.map((r) => r.decision.id), [caseId], `q=${q}`);
      assert.strictEqual(res.total, 1, `q=${q}`);
    }
    // A curated reason label that is not the code: "Suspected fraud" = high_risk_fraud.
    const fraud = await search(A, { q: 'suspected fraud' });
    assert.strictEqual(fraud.total, 3);
    assert.ok(fraud.data.every((r) => r.transaction.failureReason === 'high_risk_fraud'));
  });

  it('keeps the previous client-side search semantics, now over every case', async () => {
    const rows = await getRecentDecisions(1000, { merchantId: A.merchant.id });
    assert.strictEqual(rows.length, 125);
    for (const q of ['zara', 'asha', 'Suspected', 'card expired', 'bank_outage', seeded.multi.tx.id.slice(0, 10), '100%']) {
      const res = await search(A, { q, limit: 100 });
      assert.strictEqual(res.total, filterCases(rows, { search: q }).length, `q=${q}`);
    }
    assert.deepStrictEqual(REASON_LABELS, UI_REASON_LABELS, 'backend and UI show the same reason labels');
  });

  it('policy filter, and several filters at once', async () => {
    const blocked = await search(A, { policy: 'BLOCK' });
    assert.deepStrictEqual(blocked.counts, { all: 2, recovered: 0, progress: 0, review: 0, stopped: 2, closed: 0 });

    const approval = await search(A, { policy: 'REQUIRE_APPROVAL' });
    assert.deepStrictEqual(approval.counts, { all: 6, recovered: 0, progress: 0, review: 4, stopped: 0, closed: 2 });

    const combo = await search(A, { q: 'asha', policy: 'ALLOW', view: 'progress', limit: 100 });
    assert.strictEqual(combo.total, 110);
    assert.strictEqual(combo.counts.all, 110);
    assert.ok(combo.data.every((r) => r.customer.name === 'Asha Rao' && r.decision.guardrailResult === 'ALLOW'));

    const kiranReview = await search(A, { q: 'kiran', policy: 'REQUIRE_APPROVAL', view: 'review' });
    assert.strictEqual(kiranReview.total, 3);
    assert.strictEqual(kiranReview.counts.closed, 2, 'tab counts cover search + policy, not the tab');
  });

  it('several cases on one payment: counted as cases, once as a payment', async () => {
    const res = await search(A, { q: seeded.multi.tx.id });
    assert.strictEqual(res.total, 3);
    assert.strictEqual(res.uniquePayments, 1);
    assert.deepStrictEqual(res.counts, { all: 3, recovered: 0, progress: 1, review: 1, stopped: 1, closed: 0 });
    const inReview = await search(A, { q: seeded.multi.tx.id, view: 'review' });
    assert.deepStrictEqual(inReview.data.map((r) => r.decision.id), [seeded.multi.ids[1]]);
  });

  it('pages: stable newest-first order, no duplicates or gaps, counts identical on every page', async () => {
    const pages = await allPages(A, {}, 25);
    assert.strictEqual(pages.length, 5);
    const ids = pages.flatMap((p) => p.data.map((r) => r.decision.id));
    assert.strictEqual(ids.length, 125);
    assert.strictEqual(new Set(ids).size, 125, 'no case on two pages');
    const every = new Set((await getRecentDecisions(1000, { merchantId: A.merchant.id })).map((r) => r.decision.id));
    assert.deepStrictEqual(new Set(ids), every, 'no case missing');
    for (const p of pages) {
      assert.deepStrictEqual(p.counts, pages[0].counts);
      assert.strictEqual(p.total, 125);
    }
    const rows = pages.flatMap((p) => p.data);
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1].decision; const b = rows[i].decision;
      const ta = new Date(a.createdAt).getTime(); const tb = new Date(b.createdAt).getTime();
      // Newest first. (PostgreSQL keeps microseconds, JS Dates milliseconds: equal ms here can
      // still be ordered in the database, so ties are only checked through the page identity.)
      assert.ok(ta >= tb, `order at ${i}`);
    }
    // The same page twice returns the same rows.
    const again = await search(A, { limit: 25, offset: 50, asOf: pages[0].asOf });
    assert.deepStrictEqual(again.data.map((r) => r.decision.id), pages[2].data.map((r) => r.decision.id));

    // A filtered set pages the same way.
    const filtered = await allPages(A, { view: 'progress' }, 30);
    const fids = filtered.flatMap((p) => p.data.map((r) => r.decision.id));
    assert.strictEqual(fids.length, filtered[0].total);
    assert.strictEqual(new Set(fids).size, fids.length);
  });

  it('search text is literal: % and _ never act as wildcards', async () => {
    assert.strictEqual(containsPattern('100%_x\\'), '%100\\%\\_x\\\\%');
    const pct = await search(A, { q: '100%' });
    assert.deepStrictEqual(pct.data.map((r) => r.decision.id), seeded.odd.ids);
    const bare = await search(A, { q: '%' });
    assert.strictEqual(bare.total, 1, 'a bare % matches only text containing %');
    const injection = await search(A, { q: "' OR 1=1 --" });
    assert.strictEqual(injection.total, 0);
  });

  it('empty results', async () => {
    const res = await search(A, { q: 'no-such-customer-xyz' });
    assert.strictEqual(res.total, 0);
    assert.strictEqual(res.count, 0);
    assert.deepStrictEqual(res.data, []);
    assert.deepStrictEqual(res.counts, { all: 0, recovered: 0, progress: 0, review: 0, stopped: 0, closed: 0 });
    assert.strictEqual(res.uniquePayments, 0);
  });

  it('tenant isolation: same customer name in two merchants, no cross-tenant rows or counts', async () => {
    const a = await search(A, { q: 'zara' });
    const b = await search(B, { q: 'zara' });
    assert.deepStrictEqual(a.data.map((r) => r.decision.id), seeded.zara.ids);
    assert.deepStrictEqual(new Set(b.data.map((r) => r.decision.id)), new Set(seeded.b.ids));
    assert.strictEqual((await search(B)).counts.all, 2);
    // B's ids and amount are invisible to A, and a merchantId parameter cannot switch tenants.
    assert.strictEqual((await search(A, { q: seeded.b.tx.id })).total, 0);
    const spoof = await search(A, { merchantId: B.merchant.id });
    assert.strictEqual(spoof.counts.all, 125);
    assert.ok(!JSON.stringify(spoof).includes('777777'));
  });

  it('validates input and requires authentication', async () => {
    const get = (params, headers = bearer(A.admin.token)) => http.get('/api/decisions/search', { params, headers });
    assert.strictEqual((await get({}, {})).status, 401);
    assert.strictEqual((await get({ view: 'everything' })).status, 400);
    assert.strictEqual((await get({ policy: 'DROP' })).status, 400);
    assert.strictEqual((await get({ q: 'x'.repeat(201) })).status, 400);
    assert.strictEqual((await get({ asOf: 'yesterday-ish' })).status, 400);
    const big = (await get({ limit: 5000, offset: -3 })).data;
    assert.strictEqual(big.limit, 100, 'page size is capped');
    assert.strictEqual(big.offset, 0);
    // The old list endpoint still behaves as before.
    const legacy = (await http.get('/api/decisions?limit=100', { headers: bearer(A.admin.token) })).data;
    assert.strictEqual(legacy.count, 100);
  });

  it('asOf keeps a result set fixed while new cases arrive (runs last: adds one case)', async () => {
    const first = await search(A, { limit: 25 });
    const kiran = await A.customer('Kiran Shah', 'kiran.shah');
    const added = await A.payment({ who: kiran, cases: [ALLOW] });
    const frozen = await search(A, { limit: 25, offset: 25, asOf: first.asOf });
    assert.strictEqual(frozen.total, 125, 'same set: the new case is not counted');
    assert.ok(!frozen.data.some((r) => r.decision.id === added.ids[0]));
    const live = await search(A, { limit: 25 });
    assert.strictEqual(live.total, 126);
    assert.strictEqual(live.data[0].decision.id, added.ids[0], 'a fresh set shows it first');
  });
});
