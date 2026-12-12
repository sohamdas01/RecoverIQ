// Ask RecoverIQ suggested questions follow the selected case's real outcome (lib/ask-suggestions.js),
// and each case question is routed to that case's decision trail, not to merchant-wide numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { globalQuestions, suggestedQuestions, summaryCounts } from './ask-suggestions.js';
import { routeQuestion } from '../../../backend/services/ask/query-router.js';

const kase = (status, txStatus, extra = {}) => ({ decision: { id: 'c1', status, ...extra }, transaction: { id: 't1', status: txStatus } });
const BLOCK_OR_APPROVAL = /block|approval|approve|require/i;

const BLOCKED_Q = 'Why was the latest case blocked?';
const HELD_Q = 'Why does the latest held case need approval?';
const REVIEW_COUNT_Q = 'How many cases need review?';
const summaryWith = (blocked, pending) => ({ blocked: { cases: blocked }, pendingReview: { cases: pending } });

test('no case, zero blocked and zero held: only general questions', () => {
  const qs = suggestedQuestions(null, false, summaryCounts(summaryWith(0, 0)));
  assert.deepEqual(qs, [
    'How much revenue was recovered?',
    'How many payments failed this week?',
    'What is the recovery rate?',
    'What are the most common failure reasons?',
    'How many payments are awaiting recovery?',
  ]);
  assert.deepEqual(qs.filter((q) => BLOCK_OR_APPROVAL.test(q) || /review|held/i.test(q)), []);
});

test('no case: blocked and held questions appear only for their own non-zero count', () => {
  const blockedOnly = globalQuestions(summaryCounts(summaryWith(2, 0)));
  assert.ok(blockedOnly.includes(BLOCKED_Q));
  assert.ok(!blockedOnly.includes(HELD_Q) && !blockedOnly.includes(REVIEW_COUNT_Q));

  const heldOnly = globalQuestions(summaryCounts(summaryWith(0, 1)));
  assert.ok(heldOnly.includes(HELD_Q) && heldOnly.includes(REVIEW_COUNT_Q));
  assert.ok(!heldOnly.includes(BLOCKED_Q));

  const both = globalQuestions(summaryCounts(summaryWith(3, 4)));
  assert.deepEqual(both, [
    'How much revenue was recovered?',
    'How many payments failed this week?',
    REVIEW_COUNT_Q,
    HELD_Q,
    BLOCKED_Q,
    'What is the recovery rate?',
  ]);
  for (const qs of [blockedOnly, heldOnly, both]) assert.ok(qs.length <= 6 && new Set(qs).size === qs.length);
});

test('no case, counts not loaded (or missing): no blocked or held questions', () => {
  for (const counts of [undefined, {}, summaryCounts(null), summaryCounts({}), { blockedCases: null, pendingReviewCases: undefined }]) {
    const qs = suggestedQuestions(null, false, counts);
    assert.ok(!qs.includes(BLOCKED_Q) && !qs.includes(HELD_Q) && !qs.includes(REVIEW_COUNT_Q));
    assert.equal(qs[0], 'How much revenue was recovered?');
  }
});

test('a selected case ignores the merchant-wide counts', () => {
  const counts = summaryCounts(summaryWith(5, 5));
  assert.deepEqual(suggestedQuestions(kase('executed', 'recovered'), true, counts), suggestedQuestions(kase('executed', 'recovered'), true));
  assert.ok(!suggestedQuestions(kase('executed', 'recovered'), true, counts).includes(BLOCKED_Q));
});

test('every merchant-wide suggestion is routed the way it reads', () => {
  for (const question of globalQuestions(summaryCounts(summaryWith(1, 1))).concat(globalQuestions({ blockedCases: 0, pendingReviewCases: 0 }))) {
    const r = routeQuestion({ question });
    const expected = question === BLOCKED_Q || question === HELD_Q ? 'explanatory' : 'analytics';
    assert.equal(r.route, expected, question);
  }
});

test('recovered case: recovery questions only, never blocked or approval', () => {
  for (const status of ['executed', 'blocked', 'pending_review', 'superseded']) {
    const qs = suggestedQuestions(kase(status, 'recovered'));
    assert.ok(qs.includes('How was this payment recovered?'), status);
    assert.ok(qs.includes('When did the customer pay?'), status);
    assert.deepEqual(qs.filter((q) => BLOCK_OR_APPROVAL.test(q)), [], `recovered with case ${status}`);
    assert.ok(!qs.some((q) => /retried/i.test(q)), 'no retry question once paid');
  }
});

test('other outcomes get their own question first', () => {
  assert.equal(suggestedQuestions(kase('pending_review', 'failed'))[0], 'Why did this case require approval?');
  assert.equal(suggestedQuestions(kase('blocked', 'failed'))[0], 'Why was this case blocked?');
  assert.equal(suggestedQuestions(kase('failed', 'failed'))[0], 'Why did the recovery action fail?');
  assert.equal(suggestedQuestions(kase('executed', 'abandoned'))[0], 'Why was this payment closed?');
  assert.equal(suggestedQuestions(kase('executed', 'escalated'))[0], 'Why was this case escalated?');
  assert.equal(suggestedQuestions(kase('executed', 'failed', { finalAction: 'send_recovery_message' }))[0], 'What action was taken on this case?');
  // Only a held case is asked about approval, only a blocked case about blocking.
  assert.ok(!suggestedQuestions(kase('blocked', 'failed')).some((q) => /approval/i.test(q)));
  assert.ok(!suggestedQuestions(kase('pending_review', 'failed')).some((q) => /blocked/i.test(q)));
});

test('a selected case whose state is not loaded gets neutral questions', () => {
  const qs = suggestedQuestions({ decision: { id: 'c1' }, transaction: {} }, true);
  assert.equal(qs[0], 'What happened in this case?');
  assert.deepEqual(qs.filter((q) => BLOCK_OR_APPROVAL.test(q)), []);
  assert.deepEqual(suggestedQuestions(null, true), qs, 'case picked from the dropdown but not in the list');
});

test('every case question is answered from the selected case, not as analytics', () => {
  const all = new Set();
  for (const [status, tx] of [['executed', 'recovered'], ['pending_review', 'failed'], ['blocked', 'failed'], ['failed', 'failed'],
    ['executed', 'abandoned'], ['executed', 'escalated'], ['executed', 'failed'], [undefined, undefined]]) {
    suggestedQuestions(kase(status, tx), true).forEach((q) => all.add(q));
  }
  for (const question of all) {
    const r = routeQuestion({ question, caseId: 'case-1' });
    assert.equal(r.route, 'explanatory', question);
    assert.equal(r.caseId, 'case-1', question);
  }
});

test('the case page gives the panel the case status, and the panel uses suggestedQuestions', () => {
  const casePage = readFileSync(new URL('../app/dashboard/cases/[caseId]/page.js', import.meta.url), 'utf8');
  assert.match(casePage, /<AskRecoverIQPanel activeCaseId=\{caseId\} cases=\{\[\{ id: caseId, decision: \{ id: caseId, status, finalAction \}, transaction \}\]\} \/>/);
  const panel = readFileSync(new URL('../components/AskRecoverIQPanel.js', import.meta.url), 'utf8');
  assert.match(panel, /const suggestions = suggestedQuestions\(selectedCase, Boolean\(selectedCaseId\), summaryCounts\(summary\)\);/);
  assert.doesNotMatch(panel, /CASE_QUESTIONS|GLOBAL_QUESTIONS/);
  // The dashboard hands the panel its summary, so the no-case suggestions know the real counts.
  const dashboard = readFileSync(new URL('../app/dashboard/page.js', import.meta.url), 'utf8');
  assert.match(dashboard, /<AskRecoverIQPanel cases=\{cases\} summary=\{summary\} \/>/);
});
