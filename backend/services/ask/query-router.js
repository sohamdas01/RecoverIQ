/**
 * Ask RecoverIQ query router.
 *
 * Decides, without any model call, whether a question is
 *  - "analytics":   a numbers question answered from PostgreSQL with fixed read-only SQL, or
 *  - "explanatory": a "why / explain" question answered by the existing decision-trail + RAG pipeline, or
 *  - "unsupported": neither; the caller gets guidance instead of a guess.
 *
 * Routing is a pure function of the question, the selected case and the recent conversation, so it
 * is deterministic and testable. The question text is only ever matched against patterns here; it
 * never becomes SQL.
 */

// Metric keys understood by analytics.service.js. Order matters: first match wins.
const METRIC_PATTERNS = [
  ['human_review_rate', /\b(review|approval)\s+rate\b|\b(percent(age)?|share|proportion)\b.{0,40}\b(review|approval)/i],
  // Plural / aggregate phrasing only: "what was the outcome?" about one case stays explanatory.
  ['recovery_outcomes', /\b(most\s+common|common|top|main|all|overall|breakdown\s+of|distribution\s+of)\b.{0,30}\boutcomes\b|\boutcomes\b.{0,20}\b(breakdown|distribution|overall|so\s+far|across)\b|\bwhere\s+(do|does)\s+(the\s+|my\s+|our\s+)?(cases|payments)\s+stand\b|\bbreakdown\b.{0,20}\b(cases?|status(es)?)\b/i],
  ['recovery_rate', /\b(recovery|success|win)\s+rate\b|\bhow\s+(often|many\s+percent)\b.{0,30}recover|\b(percent(age)?|share|proportion)\b.{0,40}recover/i],
  ['top_failure_reasons', /\b(most\s+common|top|main|biggest|leading|common)\b.{0,30}\b(reasons?|causes?|failures?|declines?)\b|\bwhy\s+do\s+(most\s+)?payments\s+fail\b|\bbreakdown\b.{0,20}\b(reasons?|failures?)\b/i],
  ['at_risk', /\bat[\s-]risk\b|\boutstanding\b|\bunrecovered\b|\bstill\s+(open|owed|unpaid|failing)\b|\bnot\s+(yet\s+)?recovered\b|\b(awaiting|pending|waiting\s+for)\s+recovery\b|\byet\s+to\s+(be\s+)?recover/i],
  ['pending_review', /\b(need|needs|needing|awaiting|pending|waiting|require|requires|requiring)\b.{0,30}\b(review|approval|reviewer)\b|\breview\s+queue\b|\bheld\s+for\s+review\b/i],
  ['blocked', /\bblock(ed|s)?\b/i],
  ['revenue_recovered', /\brevenue\b|\bhow\s+much\b.{0,40}\brecover|\b(amount|money|value)\b.{0,20}\brecovered\b|\brecovered\s+(amount|value|money)\b|\bhow\s+many\b.{0,40}\b(recovered|paid\s+back)\b/i],
  ['cases_evaluated', /\bhow\s+many\s+(cases|decisions)\b|\b(number|count|total)\s+(of\s+)?cases\b|\bcases\s+(were\s+|have\s+been\s+|got\s+)?(evaluated|opened|analy[sz]ed|processed|created)\b/i],
  ['failed_payments', /\b(payments?|transactions?|charges?)\b.{0,30}\bfail(ed|ures?)?\b|\bfail(ed|ures?)\b.{0,30}\b(payments?|transactions?)\b|\bhow\s+many\s+failures?\b|\bnumber\s+of\s+failures?\b/i],
  ['overview', /\b(summary|overview|status|snapshot|how\s+are\s+we\s+doing|how\s+is\s+recovery\s+going|kpis?|metrics)\b/i],
];

const QUANT_CUE = /\b(how\s+many|how\s+much|count|number\s+of|total|sum|rate|percent(age)?|ratio|average|avg|most\s+common|top|breakdown)\b/i;
const EXPLAIN_CUE = /\b(why|explain|explanation|reason(ing)?|rationale|how\s+come|what\s+led|justify|because|walk\s+me\s+through)\b/i;
const CASE_CUE = /\b(agent\s*[12]?|analyst|executor|playbook|guardrail|policy\s+rule|recommend(ed|ation)?|propos(e|ed|al)|decision|tool|retried|retry\s+(was|wasn't|not))\b/i;
const REFERS_BACK = /\b(it|its|this|that|the\s+same|this\s+case|that\s+case|this\s+payment|that\s+payment|the\s+case|the\s+payment|the\s+customer|them)\b/i;
const FOLLOW_UP_LEAD = /^\s*(and|what\s+about|how\s+about|same\s+for|for|only|just|now)\b/i;
const MAX_FOLLOW_UP_WORDS = 7;

/**
 * Parses a time window out of the question. Returns null for "all time".
 * @returns {{ since: Date, until: Date|null, label: string }|null}
 */
export function parsePeriod(question, now = new Date()) {
  const q = question.toLowerCase();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const daysAgo = (n) => new Date(now.getTime() - n * 86400000);

  if (/\b(all\s+time|ever|overall|in\s+total)\b/.test(q)) return null;
  if (/\btoday\b/.test(q)) return { since: startOfDay(now), until: null, label: 'today' };
  if (/\byesterday\b/.test(q)) {
    const today = startOfDay(now);
    return { since: new Date(today.getTime() - 86400000), until: today, label: 'yesterday' };
  }
  let m = q.match(/\b(?:last|past)\s+(\d{1,3})\s+hours?\b/);
  if (m) {
    const n = Math.min(Math.max(parseInt(m[1], 10), 1), 720);
    return { since: new Date(now.getTime() - n * 3600000), until: null, label: `in the last ${n} hour${n === 1 ? '' : 's'}` };
  }
  m = q.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/);
  if (m) {
    const n = Math.min(Math.max(parseInt(m[1], 10), 1), 365);
    return { since: daysAgo(n), until: null, label: `in the last ${n} day${n === 1 ? '' : 's'}` };
  }
  if (/\b(this|past|last)\s+week\b|\blast\s+7\s+days\b/.test(q)) return { since: daysAgo(7), until: null, label: 'in the last 7 days' };
  if (/\bthis\s+month\b/.test(q)) return { since: new Date(now.getFullYear(), now.getMonth(), 1), until: null, label: 'this month' };
  if (/\b(past|last)\s+month\b/.test(q)) return { since: daysAgo(30), until: null, label: 'in the last 30 days' };
  return null;
}

export function detectMetric(question) {
  for (const [metric, pattern] of METRIC_PATTERNS) {
    if (pattern.test(question)) return metric;
  }
  return null;
}

// The explanatory question to ask when someone follows a number with a bare "why?".
const WHY_FOR_METRIC = {
  blocked: 'Why was the latest case blocked?',
  pending_review: 'Why does the latest held case need approval?',
};

/**
 * @param {Object} input
 * @param {string} input.question
 * @param {string} [input.caseId]   case selected in the UI, if any
 * @param {Array}  [input.history]  recent conversation, oldest first: { role, caseId, route, metric, period }
 * @param {Date}   [input.now]
 * @returns {{ route: 'analytics'|'explanatory'|'unsupported', metric?: string, period?: object|null,
 *             caseId?: string|null, effectiveQuestion: string, usedHistory: boolean }}
 */
export function routeQuestion({ question, caseId = null, history = [], now = new Date() }) {
  const q = String(question || '').trim();
  const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant') || null;
  const lastCaseId = [...history].reverse().find((m) => m.caseId)?.caseId || null;
  const words = q.split(/\s+/).filter(Boolean).length;

  const metric = detectMetric(q);
  const quantitative = QUANT_CUE.test(q);
  const explanatory = EXPLAIN_CUE.test(q);
  const period = parsePeriod(q, now);

  // 1. A numbers question. "Why" without a number cue is explanatory even if it mentions a metric
  //    word ("why was it blocked?"), so explanation wins unless there is a quantity cue.
  if (metric && (quantitative || !explanatory)) {
    return { route: 'analytics', metric, period, caseId: null, effectiveQuestion: q, usedHistory: false };
  }

  // 2. A short analytic follow-up: "and this week?", "what about the last 30 days?"
  if (!metric && !explanatory && lastAssistant?.route === 'analytics' && lastAssistant.metric
      && (period || FOLLOW_UP_LEAD.test(q)) && words <= MAX_FOLLOW_UP_WORDS) {
    return {
      route: 'analytics',
      metric: lastAssistant.metric,
      period: period || lastAssistant.period || null,
      caseId: null,
      effectiveQuestion: q,
      usedHistory: true,
    };
  }

  // 3. Explanatory. Resolve which case it is about: the selected case, else the case the
  //    conversation was just about when the question points back to it ("why was it blocked?").
  if (explanatory || CASE_CUE.test(q) || caseId) {
    let resolvedCase = caseId || null;
    let usedHistory = false;
    let effectiveQuestion = q;
    if (!resolvedCase && words <= 3 && lastAssistant?.route === 'analytics' && WHY_FOR_METRIC[lastAssistant.metric]) {
      // "How many were blocked?" -> "Why?": explain the latest such case.
      effectiveQuestion = WHY_FOR_METRIC[lastAssistant.metric];
      usedHistory = true;
    } else if (!resolvedCase && lastCaseId && (REFERS_BACK.test(q) || words <= 3)) {
      resolvedCase = lastCaseId;
      usedHistory = true;
    }
    return { route: 'explanatory', caseId: resolvedCase, effectiveQuestion, usedHistory, period: null };
  }

  return { route: 'unsupported', caseId: null, effectiveQuestion: q, usedHistory: false, period: null };
}

export const SUPPORTED_QUESTIONS_HELP =
  'I can answer two kinds of questions. Numbers from your payment records, such as "How much revenue was recovered?", ' +
  '"How many cases were evaluated?", "How many payments failed this week?", "What is the recovery rate?", ' +
  '"How many payments are awaiting recovery?", "How many cases need review?", "What are the most common recovery outcomes?" or ' +
  '"What are the most common failure reasons?". Or explanations of a decision, such as "Why was this payment blocked?" ' +
  'or "Why did the agent choose a scheduled retry?" (pick a case under Scope, or ask about the latest blocked case).';
