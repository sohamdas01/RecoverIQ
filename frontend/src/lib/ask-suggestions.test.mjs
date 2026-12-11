// Ask RecoverIQ suggested questions follow the selected case's real outcome (lib/ask-suggestions.js),
// and each case question is routed to that case's decision trail, not to merchant-wide numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GLOBAL_QUESTIONS, suggestedQuestions } from './ask-suggestions.js';
import { routeQuestion } from '../../../backend/services/ask/query-router.js';

const kase = (status, txStatus, extra = {}) => ({ decision: { id: 'c1', status, ...extra }, transaction: { id: 't1', status: txStatus } });
const BLOCK_OR_APPROVAL = /block|approval|approve|require/i;

test('no case selected: the merchant-wide questions', () => {
  assert.deepEqual(suggestedQuestions(null, false), GLOBAL_QUESTIONS);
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
  assert.match(panel, /const suggestions = suggestedQuestions\(selectedCase, Boolean\(selectedCaseId\)\);/);
  assert.doesNotMatch(panel, /CASE_QUESTIONS/);
});
