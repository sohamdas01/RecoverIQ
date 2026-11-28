import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OUTCOME_GROUPS, countByOutcome, filterCases, isAwaitingReview, outcomeGroup } from './format.js';

const c = (id, dec, tx, cust = {}) => ({
  decision: { id, guardrailResult: 'ALLOW', ...dec },
  transaction: { id: `tx_${id}`, status: 'failed', ...tx },
  customer: { name: `Customer ${id}`, email: `${id}@example.com`, ...cust },
});

test('outcomeGroup: one group per case, settled payment wins over a stale pending case', () => {
  assert.equal(outcomeGroup({ status: 'executed' }, { status: 'recovered' }), 'recovered');
  assert.equal(outcomeGroup({ status: 'pending_review' }, { status: 'recovered' }), 'recovered');
  assert.equal(outcomeGroup({ status: 'superseded' }, { status: 'recovered' }), 'recovered');
  assert.equal(outcomeGroup({ status: 'pending_review' }, { status: 'abandoned' }), 'closed');
  assert.equal(outcomeGroup({ status: 'executed' }, { status: 'abandoned' }), 'closed');
  assert.equal(outcomeGroup({ status: 'pending_review' }, { status: 'failed' }), 'review');
  assert.equal(outcomeGroup({ status: 'blocked' }, { status: 'failed' }), 'stopped');
  assert.equal(outcomeGroup({ status: 'failed' }, { status: 'failed' }), 'stopped');
  assert.equal(outcomeGroup({ status: 'executed', finalAction: 'escalate_to_human' }, { status: 'escalated' }), 'progress');
  assert.equal(outcomeGroup({ status: 'executed', finalAction: 'send_recovery_message' }, { status: 'failed' }), 'progress');
  assert.equal(outcomeGroup({ status: 'rejected' }, { status: 'failed' }), 'progress');
});

test('"review" group is exactly the cases awaiting a reviewer', () => {
  const decs = ['pending_review', 'executed', 'blocked', 'superseded', 'rejected'];
  const txs = ['failed', 'recovered', 'abandoned', 'escalated', 'pending'];
  for (const d of decs) for (const t of txs) {
    assert.equal(outcomeGroup({ status: d }, { status: t }) === 'review', isAwaitingReview({ status: d }, { status: t }), `${d}/${t}`);
  }
});

test('closed cases are counted as Closed, not In progress (Overview 47/Closed 2 vs Cases 49 mismatch)', () => {
  const cases = [
    c('a', { status: 'executed' }, { status: 'abandoned' }),
    c('b', { status: 'executed' }, { status: 'abandoned' }),
    c('c', { status: 'executed', finalAction: 'send_recovery_message' }, {}),
  ];
  const counts = countByOutcome(cases);
  assert.equal(counts.closed, 2);
  assert.equal(counts.progress, 1);
});

test('countByOutcome partitions any number of cases (more than 100) with no gaps or overlaps', () => {
  const shapes = [
    [{ status: 'executed' }, { status: 'recovered' }],
    [{ status: 'pending_review' }, { status: 'failed' }],
    [{ status: 'pending_review' }, { status: 'recovered' }],
    [{ status: 'blocked' }, { status: 'failed' }],
    [{ status: 'executed' }, { status: 'abandoned' }],
    [{ status: 'executed', finalAction: 'schedule_retry' }, { status: 'failed' }],
  ];
  const cases = Array.from({ length: 250 }, (_, i) => c(`k${i}`, ...shapes[i % shapes.length]));
  const counts = countByOutcome(cases);
  assert.equal(counts.all, 250);
  assert.equal(OUTCOME_GROUPS.reduce((acc, g) => acc + counts[g], 0), 250);
  assert.equal(counts.review, cases.filter((x) => isAwaitingReview(x.decision, x.transaction)).length);
});

test('search and policy filter narrow the set, and counts come from exactly the matching set', () => {
  const cases = [
    c('1', { status: 'pending_review', guardrailResult: 'REQUIRE_APPROVAL' }, { failureReason: 'insufficient_funds' }, { name: 'Priya Sharma' }),
    c('2', { status: 'executed', guardrailResult: 'ALLOW' }, { status: 'recovered', failureReason: 'card_expired' }, { name: 'Priya Nair' }),
    c('3', { status: 'blocked', guardrailResult: 'BLOCK' }, { failureReason: 'fraud_suspected' }, { name: 'Rahul Verma' }),
    c('4', { status: 'pending_review', guardrailResult: 'REQUIRE_APPROVAL' }, { status: 'recovered' }, { name: 'Priya Iyer' }),
  ];

  const priya = filterCases(cases, { search: '  PRIYA ' });
  assert.deepEqual(priya.map((x) => x.decision.id), ['1', '2', '4']);
  const priyaCounts = countByOutcome(priya);
  assert.equal(priyaCounts.all, 3);
  assert.equal(priyaCounts.review, 1, 'the pending case on a recovered payment is not "Needs review"');
  assert.equal(priyaCounts.recovered, 2);

  const approval = filterCases(cases, { policy: 'REQUIRE_APPROVAL' });
  assert.deepEqual(approval.map((x) => x.decision.id), ['1', '4']);
  assert.equal(filterCases(cases, { policy: 'BLOCK' }).length, 1);
  assert.equal(filterCases(cases, { policy: 'ALL' }).length, 4);

  // Search matches ids, failure reason (raw and human label) and email too.
  assert.equal(filterCases(cases, { search: 'tx_3' }).length, 1);
  assert.equal(filterCases(cases, { search: 'insufficient' }).length, 1);
  assert.equal(filterCases(cases, { search: '2@example.com' }).length, 1);

  // Both filters together.
  assert.deepEqual(filterCases(cases, { search: 'priya', policy: 'ALLOW' }).map((x) => x.decision.id), ['2']);
});
