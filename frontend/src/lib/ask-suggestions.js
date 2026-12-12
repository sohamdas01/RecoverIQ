import { deriveOutcome } from './format.js';

// Suggested questions for Ask RecoverIQ. With a case selected they follow what actually happened to
// that case (lib/format.js deriveOutcome), so a recovered case is never offered "why was it blocked?".
// Every case question avoids the analytics phrasings in backend/services/ask/query-router.js, so it
// is answered from this case's decision trail, not with merchant-wide numbers.
//
// Without a case, the blocked / held questions are offered only when such a case exists. The counts
// come from the dashboard summary: summary.blocked.cases (status 'blocked') and
// summary.pendingReview.cases (pending AND payment still open), the same definitions Ask uses to find
// "the latest blocked case" and "the latest held case" (decisions.queries.js getLatestCaseByKind).

const GENERAL_LEAD = ['How much revenue was recovered?', 'How many payments failed this week?'];
const GENERAL_MORE = ['What is the recovery rate?', 'What are the most common failure reasons?', 'How many payments are awaiting recovery?'];
const REVIEW_QUESTIONS = ['How many cases need review?', 'Why does the latest held case need approval?'];
const BLOCKED_QUESTIONS = ['Why was the latest case blocked?'];
const MAX_GLOBAL = 6;

const positive = (n) => typeof n === 'number' && n > 0;

/**
 * Merchant-wide suggestions. Counts that are zero or not loaded yet hide their questions, so the
 * panel never suggests explaining a case that does not exist.
 * @param {{ blockedCases?: number|null, pendingReviewCases?: number|null }} [counts]
 */
export function globalQuestions({ blockedCases = null, pendingReviewCases = null } = {}) {
  return [
    ...GENERAL_LEAD,
    ...(positive(pendingReviewCases) ? REVIEW_QUESTIONS : []),
    ...(positive(blockedCases) ? BLOCKED_QUESTIONS : []),
    ...GENERAL_MORE,
  ].slice(0, MAX_GLOBAL);
}

/** The counts globalQuestions needs, from GET /api/dashboard/summary (null when not loaded). */
export function summaryCounts(summary) {
  return {
    blockedCases: summary?.blocked?.cases ?? null,
    pendingReviewCases: summary?.pendingReview?.cases ?? null,
  };
}

const AGENT_QUESTIONS = ['What did Agent 1 recommend?', 'Which playbook was retrieved?', 'What action did Agent 2 propose?'];

const CASE_QUESTIONS_BY_OUTCOME = {
  recovered: ['How was this payment recovered?', 'When did the customer pay?', 'Which action led to the payment?', ...AGENT_QUESTIONS],
  review: ['Why did this case require approval?', ...AGENT_QUESTIONS],
  blocked: ['Why was this case blocked?', ...AGENT_QUESTIONS, "Why wasn't the payment retried?"],
  failed: ['Why did the recovery action fail?', ...AGENT_QUESTIONS],
  closed: ['Why was this payment closed?', ...AGENT_QUESTIONS],
  escalated: ['Why was this case escalated?', ...AGENT_QUESTIONS],
  progress: ['What action was taken on this case?', ...AGENT_QUESTIONS, "Why wasn't the payment retried?"],
};

// When the case's state is not known yet: questions that fit any case.
const NEUTRAL_CASE_QUESTIONS = ['What happened in this case?', ...AGENT_QUESTIONS];

/**
 * @param {Object|null} selectedCase  { decision, transaction } of the case in scope, or null for no case
 * @param {boolean} hasCaseScope       true when a case is selected, even if its details are not loaded
 * @param {Object} [counts]            merchant-wide counts for the no-case suggestions (summaryCounts)
 */
export function suggestedQuestions(selectedCase, hasCaseScope = Boolean(selectedCase), counts = {}) {
  if (!hasCaseScope) return globalQuestions(counts);
  const decision = selectedCase?.decision || {};
  const transaction = selectedCase?.transaction || {};
  if (!decision.status && !transaction.status) return NEUTRAL_CASE_QUESTIONS;
  return CASE_QUESTIONS_BY_OUTCOME[deriveOutcome(decision, transaction).key] || NEUTRAL_CASE_QUESTIONS;
}
