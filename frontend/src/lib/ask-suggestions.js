import { deriveOutcome } from './format.js';

// Suggested questions for Ask RecoverIQ. With a case selected they follow what actually happened to
// that case (lib/format.js deriveOutcome), so a recovered case is never offered "why was it blocked?".
// Every case question avoids the analytics phrasings in backend/services/ask/query-router.js, so it
// is answered from this case's decision trail, not with merchant-wide numbers.

export const GLOBAL_QUESTIONS = [
  'How much revenue was recovered?',
  'How many payments failed this week?',
  'How many cases need review?',
  'Why was the latest case blocked?',
  'Why does the latest held case need approval?',
];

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
 */
export function suggestedQuestions(selectedCase, hasCaseScope = Boolean(selectedCase)) {
  if (!hasCaseScope) return GLOBAL_QUESTIONS;
  const decision = selectedCase?.decision || {};
  const transaction = selectedCase?.transaction || {};
  if (!decision.status && !transaction.status) return NEUTRAL_CASE_QUESTIONS;
  return CASE_QUESTIONS_BY_OUTCOME[deriveOutcome(decision, transaction).key] || NEUTRAL_CASE_QUESTIONS;
}
