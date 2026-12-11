import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OUTCOME_GROUPS, countByOutcome, countLabel, deriveOutcome, executedActionParts, filterCases, isAwaitingReview, outcomeGroup, plural, verifiedRecoveryPayment } from './format.js';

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

// send_recovery_message creates the recovery link and its records; it delivers no email, SMS or WhatsApp.
test('a recovery-link case reads "Recovery link created", never "Link sent"', () => {
  const outcome = deriveOutcome({ status: 'modified', finalAction: 'send_recovery_message' }, { status: 'failed' });
  assert.equal(outcome.label, 'Recovery link created');
  assert.equal(outcome.key, 'progress');
});

test('executedActionParts: the email is described only by the provider answer, never assumed sent', () => {
  const text = (result) => { const p = executedActionParts('send_recovery_message', result); return `${p.prefix}${p.label}${p.suffix}`; };
  const withDelivery = (status, reason) => ({ channel: 'email', delivery: { provider: 'brevo', status, ...(reason ? { reason } : {}) } });
  assert.equal(text(withDelivery('accepted')), 'Recovery link created · email accepted for delivery');
  assert.equal(text(withDelivery('rejected', 'INVALID_CREDENTIALS')), 'Recovery link created · the email could not be sent');
  assert.equal(text(withDelivery('failed', 'PROVIDER_UNAVAILABLE')), 'Recovery link created · the email could not be sent');
  assert.equal(text(withDelivery('unconfirmed', 'PROVIDER_TIMEOUT')), 'Recovery link created · email delivery not confirmed');
  assert.equal(text(withDelivery('not_configured', 'NOT_CONFIGURED')), 'Recovery link created · no email was sent (email delivery is not set up)');
  assert.equal(text(withDelivery('skipped', 'SIMULATED_RECIPIENT_NOT_ALLOWED')), 'Recovery link created · no email was sent (simulated payment)');
  assert.equal(text(withDelivery('skipped', 'NO_VALID_RECIPIENT')), 'Recovery link created · no email was sent');
  // Records from before email delivery existed carry no delivery: nothing was sent.
  assert.equal(text({ channel: 'email' }), 'Recovery link created · no email message was sent');
  assert.equal(text({ channel: 'sms' }), 'Recovery link created · no SMS message was sent');
  assert.equal(text(undefined), 'Recovery link created');
  for (const result of [withDelivery('accepted'), withDelivery('failed'), { channel: 'email' }, undefined]) {
    assert.ok(!/Ran |over /.test(text(result)));
  }
  // Other actions keep their existing wording.
  assert.equal(`${executedActionParts('escalate_to_human').prefix}${executedActionParts('escalate_to_human').label}`, 'Ran Escalate to human');
  const close = executedActionParts('log_outcome', {});
  assert.equal(`${close.prefix}${close.label}${close.suffix}`, 'Ran Close case');
});

test('plural: one payment, zero or many payments', () => {
  assert.equal(plural(1, 'payment'), 'payment');
  assert.equal(plural(0, 'payment'), 'payments');
  assert.equal(plural(2, 'payment'), 'payments');
  assert.equal(plural(1500, 'case'), 'cases');
  assert.equal(plural(undefined, 'payment'), 'payments', 'a count still loading reads as plural next to the dash');
  assert.equal(plural('1', 'payment'), 'payment');
});

test('countLabel: the count with the right noun for 0, 1 and many', () => {
  assert.equal(countLabel(0, 'payment'), '0 payments');
  assert.equal(countLabel(1, 'payment'), '1 payment');
  assert.equal(countLabel(2, 'payment'), '2 payments');
  assert.equal(countLabel(1500, 'case'), '1,500 cases');
  assert.equal(countLabel(1, 'unique payment'), '1 unique payment');
  assert.equal(countLabel(3, 'unique payment'), '3 unique payments');
  assert.equal(countLabel(undefined, 'case'), '— cases');
  assert.equal(countLabel(null, 'case'), '— cases');
});

// No DOM renderer here: the labels are checked on the component sources, as elsewhere in this suite.
const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('failure-reason and action breakdowns: complete words, singular for one', () => {
  const src = source('../components/dashboard/Breakdown.js');
  // Visible row: "1 payment · 1 case · ₹1,499" (no truncated "pay").
  assert.match(src, /<span className="text-paper">\{row\.payments\}<\/span> \{plural\(row\.payments, 'payment'\)\} · \{countLabel\(row\.cases, 'case'\)\} · \{money\}/);
  assert.doesNotMatch(src, /\} pay ·/);
  // Screen-reader titles: "Card expired: 1 payment, 1 case, …" and "Recovery link: 1 case, …".
  assert.match(src, /\$\{countLabel\(row\.payments, 'payment'\)\}, \$\{countLabel\(row\.cases, 'case'\)\}, \$\{money\}/);
  assert.match(src, /nameOf\(row\)\}: \$\{countLabel\(row\.count, 'case'\)\}/);
  // Footer "Total 1 payment · 1 case · ₹1,499" and the note "Latest 1 case."
  assert.match(src, /Total <span className="text-paper">\{summary\.payments\.total\}<\/span> \{plural\(summary\.payments\.total, 'payment'\)\} ·\{' '\}\s*\{countLabel\(summary\.cases\.total, 'case'\)\}/);
  assert.match(src, /Latest \$\{countLabel\(n, 'case'\)\}\./);
  // Mixed-currency fallbacks too.
  assert.match(src, /` \$\{plural\(row\.count, 'case'\)\}`/);
  assert.match(src, /` \$\{plural\(cases\.length, 'case'\)\} \(mixed currencies, amounts not added\)`/);
  assert.doesNotMatch(src, /\$\{row\.(payments|cases|count)\} (payments|cases)|\} cases|' cases/);
});

test('recovery cases: range line and subtitle use singular for one', () => {
  const table = source('../components/CasesTable.js');
  // "Showing 1–1 of 1 case on 1 payment"
  assert.match(table, /\{range\.total\.toLocaleString\('en-IN'\)\}<\/span> \{plural\(range\.total, 'case'\)\}/);
  assert.match(table, /` on \$\{countLabel\(shown\.uniquePayments, 'payment'\)\}`/);
  assert.doesNotMatch(table, /<\/span> cases\b|\} payments`/);

  const page = source('../app/dashboard/cases/page.js');
  // "… cover all 1 case on 1 unique payment; 0 cases await review on 0 payments"
  assert.match(page, /cover all \$\{countLabel\(summary\.cases\.total, 'case'\)\} on \$\{countLabel\(summary\.cases\.uniquePayments, 'unique payment'\)\};/);
  assert.match(page, /\$\{countLabel\(summary\.pendingReview\.cases, 'case'\)\} \$\{summary\.pendingReview\.cases === 1 \? 'awaits' : 'await'\} review on \$\{countLabel\(summary\.pendingReview\.payments, 'payment'\)\}/);
  assert.doesNotMatch(page, /\)\} cases on|\)\} unique payments|\)\} cases await|\)\} payments`/);
});

test('dashboard overview: no fixed plural after a count', () => {
  const src = readFileSync(new URL('../components/dashboard/OverviewMetrics.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /<\/span> failed payments|<\/span> open payments|\} cases<\/span>|\} payments recovered|\} payments ·|\} cases ·/);
  assert.equal((src.match(/failed(\{' '\}\s*| )\{plural\(/g) || []).length, 2, 'both Recovered revenue blocks');
});

test('verifiedRecoveryPayment: only a recovered payment with a confirmed paidAt', () => {
  const paid = { paidAt: '2026-12-10T21:13:53Z', amount: 1499, currency: 'INR', providerPaymentId: 'pay_x' };
  assert.equal(verifiedRecoveryPayment({ status: 'recovered' }, paid), paid);
  assert.equal(verifiedRecoveryPayment({ status: 'failed' }, paid), null);
  assert.equal(verifiedRecoveryPayment({ status: 'recovered' }, null), null);
  assert.equal(verifiedRecoveryPayment({ status: 'recovered' }, { ...paid, paidAt: null }), null);
});

test('case page: one Payment recovered step, timed by the verified paidAt', () => {
  const src = readFileSync(new URL('../app/dashboard/cases/[caseId]/page.js', import.meta.url), 'utf8');
  assert.equal((src.match(/title: 'Payment recovered'/g) || []).length, 1);
  assert.match(src, /const verifiedPayment = verifiedRecoveryPayment\(transaction, recoveredPayment\);/);
  assert.match(src, /time: formatDateTime\(verifiedPayment\.paidAt\)/);
  // The execution step no longer repeats "the customer paid" when the payment has its own step.
  assert.match(src, /\? verifiedPayment \? '' : ' · the customer paid'/);
});
