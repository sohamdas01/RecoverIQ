/**
 * RecoverIQ Backend - Ask RecoverIQ Grounded Explainer Service
 * Phase 7 - Step 6: Ask RecoverIQ
 *
 * Provides grounded, evidence-backed answers to merchant queries regarding
 * recovery cases, decision lineages, policy guardrails, and aggregate telemetry.
 */

import axios from 'axios';
import { config } from '../config/index.js';
import { logger } from '../logger/index.js';
import { resolveScope } from '../auth/tenant-scope.js';
import { ObservabilityService } from '../observability/observability.service.js';
import { withSpan, injectTraceContext } from '../observability/tracing.service.js';
import { routeQuestion, SUPPORTED_QUESTIONS_HELP } from './query-router.js';
import { answerAnalyticsQuestion } from './analytics.service.js';
import { loadHistory, saveUserTurn, saveAssistantTurn, normalizeConversationId } from './chat-memory.service.js';
import { getDashboardSummary } from '../../db/queries/dashboard.queries.js';
import { getLatestCaseByKind, getDecisionsByIdsOrTransactions } from '../../db/queries/decisions.queries.js';

const askLogger = logger.withComponent('ask_recoveriq_service');

const short = (id) => String(id || '').slice(0, 8);
const utc = (t) => {
  const d = t ? new Date(t) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC` : 'an unrecorded time';
};

/**
 * The primary rule (the one the decision is recorded under) and every other rule the policy engine
 * triggered, each with its own recorded reason. appliedRules and reasons are written by the engine
 * from the same triggered-rule list, so they line up index by index.
 */
export function splitPolicyRules(policy = {}) {
  const applied = (Array.isArray(policy.appliedRules) ? policy.appliedRules : []).filter(Boolean);
  const reasons = Array.isArray(policy.reasons) ? policy.reasons : [];
  const primaryId = policy.primaryRuleId || applied[0] || null;
  const aligned = applied.length > 0 && applied.length === reasons.length;
  const reasonFor = (id) => (aligned ? reasons[applied.indexOf(id)] ?? null : null);
  return {
    primary: primaryId ? { ruleId: primaryId, reason: reasonFor(primaryId) || (applied.length <= 1 ? reasons[0] || null : null) } : null,
    secondary: applied.filter((id) => id !== primaryId).map((id) => ({ ruleId: id, reason: reasonFor(id) })),
  };
}

/**
 * What happened to this case's PAYMENT around this case, from database records only: the original
 * failure, which case/action recovered it, whether this case came from the same payment-failure
 * event being processed again, whether this case made any payment attempt, and the payment's
 * current status. Returns null when there is no recovery on record (nothing to add).
 */
export function buildPaymentHistory({ caseId, transaction = {}, timeline = [], lineage = {}, siblings = [], execution, subject }) {
  const events = [...timeline].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const charged = events.find((m) => m.eventType === 'action_executed' && m.details?.toolName === 'attempt_recovery' &&
    m.details?.success === true && m.details?.output?.status === 'recovered');
  const resolved = events.find((m) => m.eventType === 'resolved');
  const recovery = charged || resolved;
  if (!recovery) return null;

  const recoveredBy = recovery.details?.caseId || resolved?.details?.caseId || null;
  if (recoveredBy === caseId) return null; // this case is the one that recovered the payment
  const via = charged ? 'attempt_recovery (payment captured)' : (recovery.details?.razorpayPaymentId ? 'Razorpay checkout payment' : 'a recovered outcome');
  const recoveringCase = siblings.find((s) => s.id === recoveredBy);
  const sameEvent = lineage.originalEventId && recoveringCase?.lineage?.originalEventId === lineage.originalEventId;
  const amount = formatAmount(parseFloat(transaction.amount || 0) || 0, transaction.currency || 'INR');

  const parts = [
    `The ${amount} payment first failed at ${utc(transaction.createdAt)} (${transaction.failureReason || 'reason not recorded'}, ${transaction.paymentMethod || 'method not recorded'}).`,
    `It was recovered at ${utc(recovery.timestamp)} by ${recoveredBy ? `case ${short(recoveredBy)}` : 'an earlier case'} via ${via}.`,
  ];
  if (sameEvent) {
    parts.push(`Case ${short(caseId)} was created later (${utc(siblings.find((s) => s.id === caseId)?.createdAt)}) because the same payment-failure event ${short(lineage.originalEventId)} was processed a second time: a duplicate delivery of the failure that case ${short(recoveredBy)} had already recovered.`);
  } else {
    parts.push(`Case ${short(caseId)} was created after that recovery.`);
  }
  if (execution && execution.status !== 'success') {
    parts.push(`No payment attempt was made for case ${short(caseId)} (its ${execution.toolName || 'recovery'} action was ${execution.status}).`);
  } else if (!execution) {
    parts.push(`No payment attempt is recorded for case ${short(caseId)}.`);
  }
  const status = transaction.status;
  if (status && status !== 'recovered') {
    const md = transaction.metadata || {};
    const writer = md.lastOutcomeEventId ? events.find((m) => m.details?.outcomeEventId === md.lastOutcomeEventId && m.eventType !== 'resolved') : null;
    parts.push(`The payment record currently shows status '${status}', which conflicts with the recovery above` +
      (writer ? `; it was last written at ${utc(writer.timestamp)} by the reconciliation of outcome ${short(md.lastOutcomeEventId)} (${writer.details?.eventType || md.lastOutcomeType || 'outcome'}, ${writer.details?.outcome || 'unknown'})${writer.details?.caseId ? ` from case ${short(writer.details.caseId)}` : ''}.` : '.'));
  }
  return {
    caseId,
    stage: 'payment_history',
    subject,
    recoveredByCaseId: recoveredBy,
    recoveredAt: recovery.timestamp,
    duplicateOfEventId: sameEvent ? lineage.originalEventId : undefined,
    transactionStatus: status,
    detail: parts.join(' '),
    timestamp: recovery.timestamp,
  };
}

// Which case a question without a selected case is about: "why was the latest case blocked?"
// means the newest blocked case in the merchant's complete dataset.
const BLOCK_CUE = /\bblock(ed|s|ing)?\b/i;
const HELD_CUE = /\b(approval|review|reviewer|held|hold)\b/i;
export function caseKindForQuestion(question) {
  if (BLOCK_CUE.test(question)) return 'blocked';
  if (HELD_CUE.test(question)) return 'review';
  return null;
}
const KIND_LABEL = { blocked: 'blocked', review: 'held for review' };
const LATEST_LABEL = { blocked: 'The latest blocked case', review: 'The latest case held for review' };

function formatAmount(amount, currency = 'INR') {
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(amount);
  } catch {
    return `${currency} ${Math.round(amount)}`;
  }
}

// "₹75,000 from Devika Nair (case 1a2b3c4d)": names a case the way the dashboard does.
function describeCase(item) {
  const txn = item.transaction || {};
  const who = item.customer?.name ? ` from ${item.customer.name}` : '';
  return `${formatAmount(parseFloat(txn.amount || 0) || 0, txn.currency || 'INR')}${who} (case ${String(item.decision?.id || '').slice(0, 8)})`;
}

// How many earlier messages the router sees when resolving a follow-up question.
const ROUTING_HISTORY_MESSAGES = 10;
export const MAX_QUESTION_LENGTH = 1000;

export class AskRecoverIQService {
  /**
   * One conversational turn: route the question, answer it from the right source, and remember
   * both sides of the exchange for this merchant user.
   *
   *  - analytics   -> fixed read-only SQL over the caller's own payments (analytics.service.js)
   *  - explanatory -> the existing decision-trail + RAG pipeline (ask())
   *  - unsupported -> guidance, never a guessed answer
   *
   * Memory failures never block an answer: a turn that cannot be saved is still answered.
   *
   * @param {{ question: string, caseId?: string, conversationId?: string, merchantId: string, userId: string }} input
   */
  static async converse({ question, caseId, conversationId, merchantId, userId }) {
    const scope = resolveScope({ merchantId });
    const memoryScope = { merchantId: scope.merchantId, userId, conversationId };
    const conversation = normalizeConversationId(conversationId);
    const q = String(question || '').trim();

    let history = [];
    try {
      history = await loadHistory(memoryScope, ROUTING_HISTORY_MESSAGES);
    } catch (err) {
      askLogger.warn('ask_history_load_failed', { error: err.message });
    }

    const routed = routeQuestion({ question: q, caseId: caseId || null, history });
    askLogger.info('ask_routed', { route: routed.route, metric: routed.metric || null, usedHistory: routed.usedHistory });

    try {
      await saveUserTurn(memoryScope, { text: q, caseId });
    } catch (err) {
      askLogger.warn('ask_history_save_failed', { role: 'user', error: err.message });
    }

    let result;
    if (routed.route === 'analytics') {
      result = await answerAnalyticsQuestion({ metric: routed.metric, period: routed.period, merchantId: scope.merchantId });
    } else if (routed.route === 'explanatory') {
      result = await AskRecoverIQService.ask({ question: routed.effectiveQuestion, caseId: routed.caseId || undefined, merchantId: scope.merchantId });
    } else {
      result = { answer: SUPPORTED_QUESTIONS_HELP, evidence: [], isGrounded: false };
    }

    // The case this answer was about, so a follow-up like "why was it blocked?" can find it.
    const focusCaseId = routed.caseId
      || (routed.route === 'explanatory' && result.isGrounded ? (result.evidence || []).find((e) => e.caseId)?.caseId : null)
      || null;

    try {
      await saveAssistantTurn(memoryScope, {
        text: result.answer,
        caseId: focusCaseId,
        route: routed.route,
        metric: routed.metric,
        period: routed.period,
        evidence: result.evidence,
        isGrounded: result.isGrounded,
      });
    } catch (err) {
      askLogger.warn('ask_history_save_failed', { role: 'assistant', error: err.message });
    }

    return {
      answer: result.answer,
      evidence: result.evidence || [],
      isGrounded: result.isGrounded,
      route: routed.route,
      metric: routed.metric || null,
      period: routed.period ? routed.period.label : null,
      caseId: focusCaseId,
      usedHistory: routed.usedHistory,
      conversationId: conversation,
    };
  }

  /**
   * Process a natural language question grounded in recovery audit evidence.
   *
   * @param {Object} params
   * @param {string} params.question The user query
   * @param {string} [params.caseId] Optional case ID filter
   * @param {Object} [options]
   * @returns {Promise<{answer: string, evidence: Array, isGrounded: boolean}>}
   */
  static async ask({ question, caseId, merchantId, system }, options = {}) {
    // Every answer is grounded only in the calling merchant's data; refuse to run without a tenant
    const scope = resolveScope({ merchantId, system });
    if (!question || typeof question !== 'string' || question.trim().length === 0) {
      return {
        answer: 'Please provide a valid question to Ask RecoverIQ.',
        evidence: [],
        isGrounded: false,
      };
    }

    const trimmedQuestion = question.trim();
    const timeoutMs = options.timeoutMs || 4000;

    // No case selected but the question is about a blocked / held case: answer from that actual
    // case's lineage (newest such case in the complete dataset), never from an aggregate summary.
    let focus = null;
    if (!caseId) {
      const kind = caseKindForQuestion(trimmedQuestion);
      if (kind) {
        const latest = await getLatestCaseByKind(scope.merchantId ? { merchantId: scope.merchantId } : {}, kind).catch((err) => {
          askLogger.warn('ask_latest_case_lookup_failed', { kind, error: err.message });
          return undefined;
        });
        if (latest === null) {
          return {
            answer: `I could not find any case that was ${KIND_LABEL[kind]} in your records, so there is no decision to explain. ` +
              'Pick a case under Scope to ask about a specific decision.',
            evidence: [],
            isGrounded: false,
          };
        }
        if (latest) {
          caseId = latest.decision.id;
          focus = { kind, subject: describeCase(latest) };
        }
      }
    }

    askLogger.info('ask_recoveriq_received', { question: trimmedQuestion, caseId });

    return withSpan('ask_recoveriq.answer', {
      attributes: {
        'ask.question': trimmedQuestion,
        'ask.caseId': caseId || 'none',
      },
    }, async (span) => {
      // 1. Gather Grounded Evidence
      const evidence = await AskRecoverIQService.gatherEvidence({ question: trimmedQuestion, caseId, merchantId: scope.merchantId, system });
      if (focus && evidence.length) {
        // Name the case in every policy-level item, and say how it was chosen.
        for (const ev of evidence) {
          if (ev.stage === '6_policy' || ev.stage === '6b_execution_gate' || ev.stage === '7_human_review') {
            ev.subject = `${LATEST_LABEL[focus.kind]}, ${focus.subject}`;
          }
        }
        evidence.unshift({
          caseId,
          stage: 'case_lookup',
          subject: focus.subject,
          detail: `No case was selected, so this answer uses the newest case that was ${KIND_LABEL[focus.kind]} across all your records: ${focus.subject}.`,
          timestamp: new Date().toISOString(),
        });
      }

      if (evidence.length === 0) {
        return {
          answer: 'Based on the available recovery audit records, this information is not available.',
          evidence: [],
          isGrounded: false,
        };
      }

      // 2. Call Python GenAI Service (/internal/ask)
      try {
        const endpoint = `${config.genaiServiceUrl}/internal/ask`;
        const headers = {
          'x-internal-service-token': config.genaiInternalToken,
        };
        injectTraceContext(headers);

        const response = await axios.post(
          endpoint,
          {
            question: trimmedQuestion,
            caseId: caseId || null,
            evidence,
          },
          { timeout: timeoutMs, headers }
        );

        if (response.data && response.data.answer) {
          return {
            answer: response.data.answer,
            evidence: response.data.evidence || evidence,
            isGrounded: response.data.isGrounded !== false,
          };
        }
      } catch (err) {
        askLogger.warn('ask_genai_service_unavailable_using_fallback', {
          error: err.message,
          code: err.code,
        });
      }

      // 3. Resilient Grounded Fallback if GenAI service is unavailable
      return AskRecoverIQService.synthesizeDeterministicFallback({
        question: trimmedQuestion,
        caseId,
        evidence,
      });
    });
  }

  /**
   * Gather structured evidence from PostgreSQL decision lineage and audit events.
   *
   * @param {Object} params
   * @param {string} params.question
   * @param {string} [params.caseId]
   * @returns {Promise<Array<Object>>} Structured evidence items
   */
  static async gatherEvidence({ question, caseId, merchantId, system }) {
    const scope = resolveScope({ merchantId, system });
    // Query-layer services take an explicit tenant (or system) option
    const obsScope = scope.merchantId ? { merchantId: scope.merchantId } : { system: true };
    try {
      const evidence = [];

      if (caseId) {
        // Specific Case Evidence Extraction
        const explanation = await ObservabilityService.getDecisionExplanation(caseId, obsScope);
        if (!explanation) {
          return [];
        }

      const {
        transaction = {},
        customer = {},
        ml = {},
        agent1 = {},
        agent2 = {},
        policy = {},
        humanReview,
        executionGate,
        execution,
        status,
        finalAction,
        lineage = {},
        timeline = [],
      } = explanation;
      const subject = describeCase({ transaction, customer, decision: { id: caseId } });

      // 1. Payment received stage
      if (transaction.id) {
        evidence.push({
          caseId,
          stage: '1_payment_failure',
          detail: `Transaction of ${transaction.currency || 'INR'} ${(transaction.amount || 0).toFixed(2)} failed (${transaction.failureReason || 'Declined'}). Payment method: ${transaction.paymentMethod || 'card'}. Attempt #${transaction.attemptCount || 1}.`,
          timestamp: transaction.createdAt,
        });
      }

      // 2. ML Prediction stage
      if (ml.score !== undefined && ml.score !== null) {
        evidence.push({
          caseId,
          stage: '2_ml_prediction',
          detail: `ML Recovery Model (${ml.modelVersion || 'v1.0.0'}) predicted ${(ml.score * 100).toFixed(0)}% recovery probability. Top factors: ${(ml.reasonCodes || []).join(', ') || 'standard risk profile'}.`,
          timestamp: transaction.createdAt,
        });
      }

      // 3. Agent 1 Analysis
      if (agent1.recommendation) {
        evidence.push({
          caseId,
          stage: '3_agent1_analysis',
          action: agent1.recommendation,
          detail: `Agent 1 (${agent1.agentName || 'RecoveryAnalyst'}) recommended '${agent1.recommendation}' (confidence: ${((agent1.confidence || 0.8) * 100).toFixed(0)}%). Rationale: ${agent1.rationale || 'Optimal strategy selected.'}`,
          timestamp: policy.evaluatedAt || transaction.createdAt,
        });
      }

      // 4. Playbook Sources
      if (Array.isArray(agent1.playbookSources) && agent1.playbookSources.length > 0) {
        for (const pb of agent1.playbookSources) {
          evidence.push({
            caseId,
            stage: '4_rag_playbook',
            playbookId: pb.playbookId || pb.id || 'Playbook',
            detail: `Retrieved playbook '${pb.playbookId || pb.id}' from Qdrant: ${pb.strategy || pb.title || 'Guidance matched'}.`,
            timestamp: policy.evaluatedAt || transaction.createdAt,
          });
        }
      }

      // 5. Agent 2 Execution Plan
      if (agent2.proposedAction) {
        const paramStr = Object.entries(agent2.parameters || {})
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(', ');
        evidence.push({
          caseId,
          stage: '5_agent2_plan',
          action: agent2.proposedAction,
          detail: `Agent 2 (${agent2.agentName || 'RecoveryExecutor'}) proposed '${agent2.proposedAction}' with parameters: ${paramStr || 'default options'}. Rationale: ${agent2.rationale || 'Validated against playbook specifications.'}`,
          timestamp: policy.evaluatedAt || transaction.createdAt,
        });
      }

      // 6. Policy Engine Evaluation
      if (policy.decision) {
        const ruleId = policy.primaryRuleId || (policy.appliedRules && policy.appliedRules[0]) || 'GUARDRAIL_EVAL';
        const reasonStr = (policy.reasons && policy.reasons.join('; ')) || 'Evaluated safety rules';
        // Primary and secondary rules are reported separately, each with its own reason, never merged.
        const rules = splitPolicyRules({ ...policy, primaryRuleId: ruleId });
        const separate = rules.primary?.reason && rules.secondary.length > 0;
        evidence.push({
          caseId,
          stage: '6_policy',
          ruleId,
          policyDecision: policy.decision,
          subject,
          primaryRule: rules.primary || undefined,
          secondaryRules: rules.secondary.length ? rules.secondary : undefined,
          detail: separate
            ? `Policy Engine decision for case ${String(caseId).slice(0, 8)}: ${policy.decision}. Primary rule: ${ruleId}: ${rules.primary.reason} ` +
              rules.secondary.map((r) => `Secondary rule (also triggered, recorded separately): ${r.ruleId}: ${r.reason || 'no reason recorded'}`).join(' ')
            : `Policy Engine decision for case ${String(caseId).slice(0, 8)}: ${policy.decision}. Rule: ${ruleId}. Details: ${reasonStr}`,
          timestamp: policy.evaluatedAt || transaction.createdAt,
        });
      }

      // 6b. Final execution gate (kill switch / retry cooldown) refused an action the policy allowed
      if (executionGate) {
        evidence.push({
          caseId,
          stage: '6b_execution_gate',
          ruleId: executionGate.ruleId || 'EXECUTION_GATE',
          policyDecision: 'BLOCK',
          subject,
          detail: `Final execution gate blocked case ${String(caseId).slice(0, 8)} under rule ${executionGate.ruleId || 'EXECUTION_GATE'}: ${executionGate.reason || 'recovery controls refused the action'}.`,
          timestamp: executionGate.refusedAt || executionGate.at || transaction.createdAt,
        });
      }

      // 7. Human Review (fields as stored by review.service.js)
      if (humanReview) {
        const after = humanReview.policyAfter || null;
        evidence.push({
          caseId,
          stage: '7_human_review',
          ruleId: humanReview.ruleIdAfter || undefined,
          policyDecision: after || undefined,
          subject,
          detail: `Reviewer ${humanReview.reviewerId || 'merchant_admin'} chose ${humanReview.reviewAction || 'a review action'} on case ${String(caseId).slice(0, 8)}` +
            `${after ? `; policy re-evaluation after review: ${after}${humanReview.ruleIdAfter ? ` (rule ${humanReview.ruleIdAfter})` : ''}` : ''}` +
            `${(humanReview.reasonsAfter || []).length ? `, ${humanReview.reasonsAfter.join('; ')}` : ''}. Notes: ${humanReview.reasoning || humanReview.notes || 'None'}.`,
          timestamp: humanReview.reviewedAt || transaction.createdAt,
        });
      }

      // 8. Execution Tool
      if (execution) {
        evidence.push({
          caseId,
          stage: '8_execution',
          detail: `Recovery tool '${execution.toolName}' executed with status: ${execution.status} (success: ${execution.success}).`,
          timestamp: execution.executedAt || transaction.createdAt,
        });
      }

      // 9. Final Outcome
      evidence.push({
        caseId,
        stage: '9_outcome',
        detail: `Final case status: '${status}'. Final recovery action: '${finalAction || 'none'}'.`,
        timestamp: transaction.createdAt,
      });

      // 10. The payment's own history around this case (which case recovered it, duplicate event,
      // current status). Sibling cases are read on the same merchant scope as the case itself.
      const siblings = await getDecisionsByIdsOrTransactions({ transactionIds: [transaction.id] }, scope.merchantId ? { merchantId: scope.merchantId } : {})
        .then((rows) => rows.map(({ decision }) => ({ id: decision.id, createdAt: decision.createdAt, lineage: decision.agentAnalystResponse?.lineage || {} })))
        .catch(() => []);
      const history = buildPaymentHistory({ caseId, transaction, timeline, lineage, siblings, execution, subject });
      if (history) evidence.push(history);

    } else {
      // Aggregate evidence: the dashboard summary over the COMPLETE dataset (same figures the
      // dashboard shows), never a recent window. Unavailable without a merchant scope.
      if (scope.merchantId) {
        const sum = await getDashboardSummary({ merchantId: scope.merchantId });
        const perCurrency = sum.revenue.byCurrency
          .map((r) => `${formatAmount(r.recoveredAmount, r.currency)} recovered from ${r.recoveredPayments} payments, ` +
            `${formatAmount(r.openAmount, r.currency)} still at risk across ${r.openPayments} open payments`)
          .join('; ') || 'no payments recorded';
        evidence.push({
          stage: 'aggregate_metrics',
          source: 'dashboard_summary',
          generatedAt: sum.generatedAt,
          detail:
            `Across all ${sum.cases.total} cases on ${sum.cases.uniquePayments} unique payments (complete dataset, generated ${sum.generatedAt}): ` +
            `${perCurrency}${sum.revenue.byCurrency.length > 1 ? ' (currencies are not added together)' : ''}. ` +
            `Recovery rate ${sum.recoveryRate.payments}% of payments. ${sum.blocked.cases} cases blocked on ${sum.blocked.payments} payments ` +
            `(${sum.outcomes.stopped} cases blocked or failed on payments still open). ` +
            `${sum.humanReview.cases.rate}% of cases went to human review (${sum.humanReview.cases.routed} of ${sum.cases.total}); ` +
            `${sum.pendingReview.cases} cases awaiting human review on ${sum.pendingReview.payments} payments.`,
          timestamp: sum.generatedAt,
        });
      }

      const recentActivity = await ObservabilityService.getRecentActivity(20, obsScope);
      for (const act of recentActivity.slice(0, 8)) {
        if (!act.caseId) continue;
        evidence.push({
          caseId: act.caseId,
          stage: act.eventType,
          ruleId: act.policyDecision,
          detail: `Case ${act.caseId.slice(0, 8)}: ${act.summary || act.eventType}${act.action ? ` (action: ${act.action})` : ''}`,
          timestamp: act.timestamp,
        });
      }
    }

      return evidence;
    } catch (err) {
      askLogger.warn('gather_evidence_error', { error: err.message });
      return [];
    }
  }

  /**
   * Deterministic grounded synthesis fallback.
   */
  static synthesizeDeterministicFallback({ question, caseId, evidence }) {
    const qLower = question.toLowerCase();
    const citations = [];

    // Block reason query
    if (qLower.includes('block')) {
      // Only an actual BLOCK record (policy, execution gate or post-review policy) explains a block.
      const blockEv = evidence.find((e) => e.policyDecision === 'BLOCK' && ['6_policy', '6b_execution_gate', '7_human_review'].includes(e.stage));
      if (!blockEv) {
        const pol = evidence.find((e) => e.stage === '6_policy');
        if (pol) {
          return {
            answer: `${pol.subject ? `Case ${pol.subject}` : 'This case'} was not blocked: the Policy Engine decision was **${pol.policyDecision}** (rule ${pol.ruleId}). ${pol.detail}`,
            evidence: [{ caseId: pol.caseId || caseId, stage: 'Policy Guardrail', ruleId: pol.ruleId, timestamp: pol.timestamp, detail: pol.detail }],
            isGrounded: true,
          };
        }
      }
      if (blockEv) {
        citations.push({
          caseId: blockEv.caseId || caseId,
          stage: 'Policy Guardrail',
          ruleId: blockEv.ruleId || 'POLICY_BLOCK',
          timestamp: blockEv.timestamp,
          detail: blockEv.detail,
        });
        const who = blockEv.subject ? (blockEv.subject.startsWith('The latest') ? `${blockEv.subject},` : `Case ${blockEv.subject}`) : 'This case';
        const history = evidence.find((e) => e.stage === 'payment_history' && (!e.caseId || e.caseId === (blockEv.caseId || caseId)));
        if (history) {
          citations.push({ caseId: history.caseId, stage: 'Payment History', timestamp: history.timestamp, detail: history.detail });
        }
        let body;
        if (blockEv.primaryRule?.reason && blockEv.secondaryRules?.length) {
          body = `${who} was blocked by the Policy Engine under primary rule **${blockEv.primaryRule.ruleId}**: ${blockEv.primaryRule.reason}` +
            blockEv.secondaryRules.map((r) => `\n\nSecondary rule, also triggered and recorded separately: **${r.ruleId}**: ${r.reason || 'no reason recorded'}`).join('');
        } else {
          body = `${who} was blocked by the Policy Engine under rule **${blockEv.ruleId || 'POLICY_BLOCK'}**. ${blockEv.detail}`;
        }
        return {
          answer: history ? `${body}\n\n${history.detail}` : body,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Approval requirement query
    if (qLower.includes('approval') || qLower.includes('review')) {
      const appEv = evidence.find((e) => e.stage === '6_policy' && e.policyDecision === 'REQUIRE_APPROVAL');
      if (appEv) {
        citations.push({
          caseId: appEv.caseId || caseId,
          stage: 'Policy Gating / HITL',
          ruleId: appEv.ruleId || 'REQUIRE_APPROVAL',
          timestamp: appEv.timestamp,
          detail: appEv.detail,
        });
        const who = appEv.subject ? (appEv.subject.startsWith('The latest') ? `${appEv.subject},` : `Case ${appEv.subject}`) : 'This case';
        return {
          answer: `${who} required merchant approval because the Policy Engine evaluated rule **${appEv.ruleId || 'REQUIRE_APPROVAL'}**. ${appEv.detail}`,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Agent 1 recommendation query
    if (qLower.includes('agent 1') || qLower.includes('recommend') || qLower.includes('analyst')) {
      const a1Ev = evidence.find((e) => e.stage === '3_agent1_analysis');
      if (a1Ev) {
        citations.push({
          caseId: a1Ev.caseId || caseId,
          stage: 'Agent 1 (Recovery Analyst)',
          timestamp: a1Ev.timestamp,
          detail: a1Ev.detail,
        });
        return {
          // State the recommendation once, then only the rationale from the evidence line.
          answer: `Agent 1 (Recovery Analyst) recommended action **${a1Ev.action || 'attempt_recovery'}**.${
            a1Ev.detail?.includes('Rationale:') ? ` Rationale: ${a1Ev.detail.split('Rationale:').slice(1).join('Rationale:').trim()}` : ''
          }`,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Playbook query
    if (qLower.includes('playbook') || qLower.includes('rag')) {
      const pbEv = evidence.find((e) => e.stage === '4_rag_playbook');
      if (pbEv) {
        citations.push({
          caseId: pbEv.caseId || caseId,
          stage: 'Qdrant RAG Retrieval',
          playbookId: pbEv.playbookId,
          timestamp: pbEv.timestamp,
          detail: pbEv.detail,
        });
        return {
          answer: `The recovery playbook retrieved from Qdrant was **${pbEv.playbookId || 'Standard Playbook'}**. ${pbEv.detail}`,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Agent 2 query
    if (qLower.includes('agent 2') || qLower.includes('propose') || qLower.includes('executor')) {
      const a2Ev = evidence.find((e) => e.stage === '5_agent2_plan');
      if (a2Ev) {
        citations.push({
          caseId: a2Ev.caseId || caseId,
          stage: 'Agent 2 (Recovery Executor)',
          timestamp: a2Ev.timestamp,
          detail: a2Ev.detail,
        });
        return {
          answer: `Agent 2 (Recovery Executor) proposed action **${a2Ev.action || 'attempt_recovery'}**. Details: ${a2Ev.detail}`,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Revenue query
    if (qLower.includes('revenue') || qLower.includes('how much') || qLower.includes('recovered')) {
      const revEv = evidence.find((e) => e.stage === 'aggregate_metrics' || e.stage === '1_payment_failure');
      // A global money question without the complete-dataset summary is never answered from fragments.
      if (!revEv && !caseId) {
        return { answer: 'The complete revenue figures are not available right now, so I will not estimate them.', evidence: [], isGrounded: false };
      }
      if (revEv) {
        citations.push({
          caseId: revEv.caseId || caseId,
          stage: 'Recovery Revenue & Telemetry',
          timestamp: revEv.timestamp,
          detail: revEv.detail,
        });
        return {
          answer: revEv.stage === 'aggregate_metrics' ? revEv.detail : `Recovery revenue status: ${revEv.detail}`,
          evidence: citations,
          isGrounded: true,
        };
      }
    }

    // Default grounded list
    for (const ev of evidence.slice(0, 4)) {
      citations.push({
        caseId: ev.caseId || caseId,
        stage: ev.stage,
        ruleId: ev.ruleId,
        playbookId: ev.playbookId,
        timestamp: ev.timestamp,
        detail: ev.detail,
      });
    }

    const bullets = citations.map((c) => `- **${c.stage}**: ${c.detail}`).join('\n');
    return {
      answer: `Based on the authoritative audit trail:\n\n${bullets}`,
      evidence: citations,
      isGrounded: true,
    };
  }
}
