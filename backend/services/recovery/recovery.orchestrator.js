/**
 * RecoverIQ Recovery Orchestrator
 * Phase 5 - Step 6: Decision Persistence, Audit & Observability
 *
 * Coordinates the full recovery decision lifecycle:
 * ML Prediction -> Agent 1 (Analyst) -> Agent 2 (Executor) -> Backend Validation -> Policy Engine (Authority) -> Execution Gate -> Persistence -> Outcome
 *
 * Lineage:
 * event -> ML prediction -> Agent 1 analysis -> Agent 2 proposal -> Policy evaluation -> Human review (if required) -> Execution -> Outcome
 */

import crypto from 'crypto';
import { RecoveryAnalystClient } from '../agents/recovery-analyst.client.js';
import { RecoveryExecutorClient } from '../agents/recovery-executor.client.js';
import { evaluatePolicy, POLICY_DECISIONS } from '../policy/index.js';
import { loadRecoveryControls } from '../policy/recovery-controls.js';
import { executeTool } from '../tools/index.js';
import { getMLPrediction } from '../ml/index.js';
import { ObservabilityService, AUDIT_EVENT_TYPES, withSpan } from '../observability/index.js';
import { createDecision, markDecisionExecutionRejected, supersedeStaleReviews } from '../../db/queries/decisions.queries.js';
import { createAction, updateActionResult } from '../../db/queries/actions.queries.js';
import { EVENT_TYPES, OUTCOME_TYPES, classifyToolOutcome } from '../../kafka/schemas/events.schema.js';
import { logger, updateCorrelationContext } from '../logger/index.js';
import { metrics } from '../metrics/index.js';

const orchestratorLogger = logger.withComponent('recovery_orchestrator');

/** Raised when another run of the same pipeline event already created its case (migration 0006). */
export class PipelineEventAlreadyHasCaseError extends Error {
  constructor(pipelineEventId) {
    super(`Pipeline event ${pipelineEventId} already has a case; another run of this event owns it.`);
    this.code = 'PIPELINE_EVENT_ALREADY_HAS_CASE';
    this.pipelineEventId = pipelineEventId;
    this.isPermanent = true;
  }
}

function isPipelineEventUniqueViolation(err) {
  const pgErr = err?.cause?.code ? err.cause : err;
  return pgErr?.code === '23505' && String(pgErr.constraint || pgErr.message || '').includes('decisions_pipeline_event_uidx');
}

export class RecoveryOrchestrator {
  /**
   * Reads the persisted kill switch + cooldown for the policy context (feature #15). A separate
   * method so tests can reproduce the race where this read goes stale before execution; the atomic
   * execution gate in executeTool() is what has the final say.
   */
  static async loadRecoveryControls(transactionId) {
    return loadRecoveryControls(transactionId);
  }

  /**
   * Orchestrates the complete end-to-end recovery pipeline for an authoritative transaction
   *
   * @param {Object} params Pipeline input parameters
   * @param {Object} params.transaction Authoritative PostgreSQL transaction record
   * @param {Object} params.customer Customer record
   * @param {Object} [params.customerStats] Historical customer stats
   * @param {string} [params.originalEventId] Ingestion event ID for tracing
   * @param {Object} [params.options] Execution options
   * @param {string} [params.options.pipelineEventId] Consumed Kafka event this run belongs to. Stamped on
   *   the case (unique: one case per event), used as the action idempotency key prefix.
   * @param {string} [params.options.outcomeEventId] Stable outcome eventId (so a re-publish after a
   *   crash is de-duplicated by the outcome consumer). Random when omitted.
   * @param {Object} [params.options.hooks] Test seam: `checkpoint(stage, info)` is awaited at
   *   'decision_persisted' and 'tool_executed' (after the tool returned, before its result is stored).
   * @returns {Promise<Object>} Complete pipeline result with decision, execution, and outcome payload
   */
  static async orchestrateRecovery({
    transaction,
    customer,
    customerStats = {},
    eventId: directEventId = null,
    originalEventId = null,
    replayEventId: directReplayEventId = null,
    options = {},
  }) {
    const eventId = directEventId || options.eventId || crypto.randomUUID();
    const replayEventId = directReplayEventId || options.replayEventId || null;
    const pipelineEventId = options.pipelineEventId || null;
    const checkpoint = async (stage, info) => {
      if (typeof options.hooks?.checkpoint === 'function') await options.hooks.checkpoint(stage, info);
    };

    return withSpan('recovery.pipeline', {
      attributes: {
        'transaction.id': transaction.id,
        'event.id': eventId,
        'customer.id': customer?.id || transaction.customerId || 'unknown',
        ...(originalEventId ? { 'lineage.original_event_id': originalEventId } : {}),
        ...(replayEventId ? { 'lineage.replay_event_id': replayEventId } : {}),
      },
    }, async (pipelineSpan) => {
      const startTime = Date.now();

    updateCorrelationContext({
      eventId,
      transactionId: transaction.id,
      customerId: customer?.id || transaction.customerId,
      originalEventId,
      replayEventId,
    });

    orchestratorLogger.info('recovery_pipeline_started', {
      event: 'recovery_pipeline_started',
      transactionId: transaction.id,
      amount: parseFloat(transaction.amount),
      failureReason: transaction.failureReason,
      paymentMethod: transaction.paymentMethod,
    });

    // Record Ingestion Audit Event
    await ObservabilityService.recordLifecycleEvent({
      transactionId: transaction.id,
      eventId,
      eventType: AUDIT_EVENT_TYPES.RECOVERY_RECEIVED,
      details: {
        amount: parseFloat(transaction.amount),
        currency: transaction.currency || 'INR',
        failureReason: transaction.failureReason,
        attemptCount: transaction.attemptCount || 1,
        paymentMethod: transaction.paymentMethod,
        originalEventId,
        replayEventId,
      },
    });

    // -------------------------------------------------------------
    // Step 1: ML Recovery Likelihood Inference (Phase 3 Integration)
    // -------------------------------------------------------------
    const mlPrediction = options.mlPrediction || await getMLPrediction({
      amount: parseFloat(transaction.amount),
      payment_method: transaction.paymentMethod,
      failure_reason: transaction.failureReason,
      attempt_count: transaction.attemptCount || 1,
      days_since_failure: 0.0,
      day_of_month: new Date().getDate(),
      hour_of_day: new Date().getHours(),
      previous_successes: customerStats.previousSuccesses || 0,
      previous_failures: customerStats.previousFailures || 0,
      previous_recovery_success: !!customerStats.previousRecoverySuccess,
      is_subscription: transaction.paymentMethod === 'subscription_mandate',
    });

    orchestratorLogger.info('ml_inference_completed', {
      event: 'ml_inference_completed',
      mlScore: mlPrediction.probability,
      modelVersion: mlPrediction.model_version,
      isFallback: mlPrediction.model_version?.includes('fallback') || false,
    });

    // -------------------------------------------------------------
    // Step 2: Agent 1 (Recovery Analyst) Strategic Analysis
    // -------------------------------------------------------------
    const agent1Analysis = options.agent1Analysis || await RecoveryAnalystClient.analyze({
      transaction,
      customer,
      customerStats,
      mlPrediction,
    }, options.agent1Options || {});

    orchestratorLogger.info('agent1_analyst_completed', {
      event: 'agent1_analyst_completed',
      recommendation: agent1Analysis.recommendation,
      confidence: agent1Analysis.confidence,
      isFallback: agent1Analysis.isFallback || false,
    });

    // -------------------------------------------------------------
    // Step 3: Agent 2 (Recovery Executor / Action Planner) Proposal
    // -------------------------------------------------------------
    const agent2Proposal = options.agent2Proposal || await RecoveryExecutorClient.plan({
      transaction,
      customer,
      customerStats,
      mlPrediction,
      agent1Recommendation: agent1Analysis,
    }, options.agent2Options || {});

    orchestratorLogger.info('agent2_executor_completed', {
      event: 'agent2_executor_completed',
      proposedAction: agent2Proposal.proposedAction,
      confidence: agent2Proposal.confidence,
      isFallback: agent2Proposal.isFallback || false,
    });

    // -------------------------------------------------------------
    // Step 4: Backend Sanitization & Policy Context Normalization
    // -------------------------------------------------------------
    const sanitizedParams = RecoveryExecutorClient.sanitizeParameters(
      agent2Proposal.proposedAction,
      agent2Proposal.parameters || {}
    );

    const normalizedPolicyContext = {
      transaction: {
        id: transaction.id,
        amount: parseFloat(transaction.amount),
        currency: transaction.currency || 'INR',
        status: transaction.status,
        failureReason: transaction.failureReason,
        attemptCount: transaction.attemptCount || 1,
        paymentMethod: transaction.paymentMethod,
        metadata: transaction.metadata || {},
      },
      customer: customer || (transaction.customerId ? { id: transaction.customerId } : null),
      subscription: transaction.paymentMethod === 'subscription_mandate',
      recoveryContext: customerStats,
      mlPrediction,
      agent1Recommendation: agent1Analysis,
      agent2Proposal,
      proposedAction: agent2Proposal.proposedAction,
      toolParams: sanitizedParams,
      metadata: transaction.metadata || {},
      // Feature #15: persisted kill switch + retry cooldown, read from PostgreSQL (never from the event).
      recoveryControls: await RecoveryOrchestrator.loadRecoveryControls(transaction.id),
    };

    // -------------------------------------------------------------
    // Step 5: Policy Engine Evaluation (Sole Backend Authority)
    // -------------------------------------------------------------
    const policyResult = await withSpan('policy.evaluation', {
      attributes: {
        'transaction.id': transaction.id,
        'ml.probability': mlPrediction.probability,
        'agent1.recommendation': agent1Analysis.recommendation,
        'agent2.proposed_action': agent2Proposal.proposedAction,
      },
    }, async (policySpan) => {
      const result = evaluatePolicy(normalizedPolicyContext);
      policySpan.setAttribute('policy.decision', result.decision);
      if (result.ruleId) policySpan.setAttribute('policy.rule_id', result.ruleId);
      if (result.policyVersion) policySpan.setAttribute('policy.version', result.policyVersion);
      return result;
    });
    metrics.recordPolicyEvaluation(policyResult.decision, policyResult.policyVersion);

    orchestratorLogger.info('policy_evaluation_completed', {
      event: 'policy_evaluation_completed',
      decision: policyResult.decision,
      ruleId: policyResult.ruleId,
      appliedRules: policyResult.appliedRules,
      policyVersion: policyResult.policyVersion,
    });

    // Record Policy Evaluation Audit Event
    await ObservabilityService.recordLifecycleEvent({
      transactionId: transaction.id,
      eventId,
      eventType: AUDIT_EVENT_TYPES.POLICY_EVALUATED,
      details: {
        policyDecision: policyResult.decision,
        primaryRuleId: policyResult.ruleId,
        appliedRules: policyResult.appliedRules,
        reasons: policyResult.reasons,
        mlProbability: mlPrediction.probability,
        agent1Recommendation: agent1Analysis.recommendation,
        agent2ProposedAction: agent2Proposal.proposedAction,
      },
    });

    // -------------------------------------------------------------
    // Step 6: Atomic Decision Record Persistence with Lineage
    // -------------------------------------------------------------
    const decisionStatus = policyResult.decision === POLICY_DECISIONS.ALLOW
      ? 'executed'
      : policyResult.decision === POLICY_DECISIONS.REQUIRE_APPROVAL
      ? 'pending_review'
      : 'blocked';

    const decisionInput = {
      transactionId: transaction.id,
      agentAnalystResponse: {
        lineage: {
          transactionId: transaction.id,
          eventId,
          originalEventId: originalEventId || null,
          replayEventId: replayEventId || null,
          // One case per consumed event (unique index, migration 0006).
          ...(pipelineEventId ? { pipelineEventId } : {}),
          // Feature #19: set when this decision is the execution of a due scheduled retry.
          ...(options.scheduledRetry ? {
            scheduledRetryJobId: options.scheduledRetry.jobId,
            scheduledRetryRunKey: options.scheduledRetry.runKey,
            scheduledRetryOriginalCaseId: options.scheduledRetry.originalDecisionId,
            scheduledRetryDueAt: options.scheduledRetry.dueAt,
          } : {}),
        },
        ml: {
          modelName: 'recoveriq-xgboost',
          modelVersion: mlPrediction.model_version || 'v1.0.0',
          probability: mlPrediction.probability,
          reasonCodes: mlPrediction.reason_codes || [],
          attributions: mlPrediction.attributions || [],
          isFallback: mlPrediction.model_version?.includes('fallback') || false,
          predictedAt: new Date().toISOString(),
        },
        agent1: {
          agentName: agent1Analysis.agentName || 'RecoveryAnalyst',
          agentVersion: agent1Analysis.agentVersion || 'v1.0',
          recommendation: agent1Analysis.recommendation,
          confidence: agent1Analysis.confidence,
          rationale: agent1Analysis.rationale,
          reasonCodes: agent1Analysis.reasonCodes || [],
          suggestedParameters: ObservabilityService.sanitizeForAudit(agent1Analysis.suggestedParameters || {}),
          playbookSources: agent1Analysis.playbookSources || [],
          isFallback: agent1Analysis.isFallback || false,
          latencyMs: agent1Analysis.latencyMs || null,
          timestamp: new Date().toISOString(),
        },
        agent2: {
          agentName: agent2Proposal.agentName || 'RecoveryExecutor',
          agentVersion: agent2Proposal.agentVersion || 'v1.0',
          proposedAction: agent2Proposal.proposedAction,
          confidence: agent2Proposal.confidence,
          rationale: agent2Proposal.rationale,
          reasonCodes: agent2Proposal.reasonCodes || [],
          parameters: ObservabilityService.sanitizeForAudit(sanitizedParams),
          isFallback: agent2Proposal.isFallback || false,
          latencyMs: agent2Proposal.latencyMs || null,
          timestamp: new Date().toISOString(),
        },
        policy: {
          decision: policyResult.decision,
          policyVersion: policyResult.policyVersion,
          primaryRuleId: policyResult.ruleId,
          appliedRules: policyResult.appliedRules,
          reasons: policyResult.reasons,
          evaluatedAt: policyResult.evaluatedAt,
        },
        confidence: agent2Proposal.confidence,
        rawReasoning: agent2Proposal.rationale,
        suggestedTool: agent2Proposal.proposedAction,
        toolParams: sanitizedParams,
        reasonCodes: agent2Proposal.reasonCodes || [],
        isFallback: agent2Proposal.isFallback || false,
        latencyMs: Date.now() - startTime,
        appliedRules: policyResult.appliedRules,
        ruleId: policyResult.ruleId,
        reasons: policyResult.reasons,
        policyVersion: policyResult.policyVersion,
        evaluatedAt: policyResult.evaluatedAt,
        mlReasonCodes: mlPrediction.reason_codes || [],
        mlModelVersion: mlPrediction.model_version,
        mlAttributions: mlPrediction.attributions || [],
      },
      mlScore: mlPrediction.probability,
      recommendedAction: agent2Proposal.proposedAction,
      guardrailResult: policyResult.decision,
      finalAction: policyResult.decision === POLICY_DECISIONS.ALLOW ? agent2Proposal.proposedAction : undefined,
      reasoning: `${agent2Proposal.rationale} | Policy: ${policyResult.reason}`,
      status: decisionStatus,
    };
    let decision;
    try {
      decision = await createDecision(decisionInput);
    } catch (err) {
      if (pipelineEventId && isPipelineEventUniqueViolation(err)) throw new PipelineEventAlreadyHasCaseError(pipelineEventId);
      throw err;
    }
    await checkpoint('decision_persisted', { decisionId: decision.id, decisionStatus });

    updateCorrelationContext({ caseId: decision.id });
    pipelineSpan.setAttribute('case.id', decision.id);

    orchestratorLogger.info('decision_persisted', {
      event: 'decision_persisted',
      caseId: decision.id,
      decisionStatus,
      guardrailResult: policyResult.decision,
      recommendedAction: agent2Proposal.proposedAction,
    });

    // -------------------------------------------------------------
    // Step 7: Execution Gate (Strict Policy Authority Gate)
    // -------------------------------------------------------------
    let executionResult = null;
    let outcomeEventType = EVENT_TYPES.RECOVERY_COMPLETED;
    let outcomeStatus = OUTCOME_TYPES.RECOVERED;

    if (policyResult.decision === POLICY_DECISIONS.ALLOW) {
      const toolExecStartTime = Date.now();
      // Stable per event + action: a gateway that supports idempotency keys would receive this, and it
      // is recorded on the action row so a reconciliation can match the external attempt.
      const idempotencyKey = pipelineEventId ? `${pipelineEventId}:${agent2Proposal.proposedAction}` : undefined;

      // Record pending action in DB
      const actionRecord = await createAction({
        decisionId: decision.id,
        toolName: agent2Proposal.proposedAction,
        toolParams: {
          ...sanitizedParams,
          transactionId: transaction.id,
          amount: parseFloat(transaction.amount),
          currency: transaction.currency,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
        status: 'pending',
      });

      // Execute bounded tool
      executionResult = await withSpan('tool.execution', {
        attributes: {
          'tool.name': agent2Proposal.proposedAction,
          'transaction.id': transaction.id,
          'case.id': decision.id,
        },
      }, async (toolSpan) => {
        const result = await executeTool(agent2Proposal.proposedAction, {
          ...sanitizedParams,
          transactionId: transaction.id,
          amount: parseFloat(transaction.amount),
          currency: transaction.currency,
          actionId: actionRecord?.id, // lets schedule_retry turn this action row into a durable job
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        toolSpan.setAttribute('tool.success', !!result.success);
        return result;
      });
      await checkpoint('tool_executed', { decisionId: decision.id, actionId: actionRecord?.id, success: !!executionResult.success });

      const execDurationMs = Date.now() - toolExecStartTime;

      if (executionResult.blocked) {
        // The final execution gate refused (retry cooldown already claimed, or the merchant paused
        // recovery after the policy read). Nothing ran, so the case must not read as executed.
        ({ decision, outcomeEventType, outcomeStatus } = await RecoveryOrchestrator.recordExecutionGateRejection({
          decision, transaction, eventId, actionRecord, executionResult, policyResult,
          proposedAction: agent2Proposal.proposedAction,
        }));
      } else {
        metrics.recordToolExecution(agent2Proposal.proposedAction, executionResult.success, execDurationMs / 1000);

        orchestratorLogger.info('tool_execution_completed', {
          event: 'tool_execution_completed',
          toolName: agent2Proposal.proposedAction,
          success: executionResult.success,
          durationMs: execDurationMs,
        });

        // Update action record in DB
        if (actionRecord?.id) {
          await updateActionResult(
            actionRecord.id,
            executionResult.success ? 'success' : 'failed',
            ObservabilityService.sanitizeForAudit(executionResult.output || {})
          );
        }

        // Record Execution Audit Event
        await ObservabilityService.recordLifecycleEvent({
          transactionId: transaction.id,
          caseId: decision.id,
          eventId,
          eventType: AUDIT_EVENT_TYPES.ACTION_EXECUTED,
          details: {
            toolName: agent2Proposal.proposedAction,
            durationMs: execDurationMs,
            success: executionResult.success,
            output: ObservabilityService.sanitizeForAudit(executionResult.output || {}),
          },
        });

        // Determine outcome classification
        if (!executionResult.success) {
          outcomeEventType = EVENT_TYPES.RECOVERY_FAILED;
          outcomeStatus = OUTCOME_TYPES.FAILED;
        } else {
          ({ eventType: outcomeEventType, outcome: outcomeStatus } = classifyToolOutcome(agent2Proposal.proposedAction));
        }
      }

    } else if (policyResult.decision === POLICY_DECISIONS.REQUIRE_APPROVAL) {
      outcomeEventType = EVENT_TYPES.RECOVERY_SCHEDULED;
      outcomeStatus = OUTCOME_TYPES.PENDING_REVIEW;
      executionResult = null;
      metrics.recordHitlPendingCreated();

      orchestratorLogger.info('recovery_pending_review', {
        event: 'recovery_pending_review',
        caseId: decision.id,
        ruleId: policyResult.ruleId,
      });

      await ObservabilityService.recordLifecycleEvent({
        transactionId: transaction.id,
        caseId: decision.id,
        eventId,
        eventType: AUDIT_EVENT_TYPES.PENDING_REVIEW,
        details: {
          primaryRuleId: policyResult.ruleId,
          reasons: policyResult.reasons,
        },
      });

      // The payment may have been settled by another case while this one was being analysed
      // (policy saw the older status). A review on a settled payment could never run, so close it
      // now rather than leaving it in the queue. No-op while the payment is still open.
      const closed = await supersedeStaleReviews(transaction.id, {
        reason: 'Payment was settled by another case while this case was being analysed.',
      });
      if (closed.some((c) => c.id === decision.id)) decision = { ...decision, status: 'superseded' };

    } else {
      outcomeEventType = EVENT_TYPES.RECOVERY_FAILED;
      outcomeStatus = OUTCOME_TYPES.BLOCKED;
      executionResult = null;

      orchestratorLogger.info('recovery_blocked', {
        event: 'recovery_blocked',
        caseId: decision.id,
        ruleId: policyResult.ruleId,
      });

      await ObservabilityService.recordLifecycleEvent({
        transactionId: transaction.id,
        caseId: decision.id,
        eventId,
        eventType: AUDIT_EVENT_TYPES.RECOVERY_BLOCKED,
        details: {
          primaryRuleId: policyResult.ruleId,
          reasons: policyResult.reasons,
        },
      });
    }

    // -------------------------------------------------------------
    // Step 8: Construct Complete Outcome Event Payload
    // -------------------------------------------------------------
    const totalDurationMs = Date.now() - startTime;
    metrics.recordRecoveryPipeline(outcomeStatus, agent2Proposal.proposedAction, totalDurationMs / 1000);
    orchestratorLogger.info('recovery_pipeline_completed', {
      event: 'recovery_pipeline_completed',
      caseId: decision.id,
      outcome: outcomeStatus,
      decision: policyResult.decision,
      durationMs: totalDurationMs,
    });

    const outcomePayload = {
      eventId: options.outcomeEventId || crypto.randomUUID(),
      eventType: outcomeEventType,
      occurredAt: new Date().toISOString(),
      transactionId: transaction.id,
      caseId: decision.id,
      customerId: customer?.id || transaction.customerId,
      outcome: outcomeStatus,
      toolName: agent2Proposal.proposedAction,
      recoveredAmount: (outcomeStatus === OUTCOME_TYPES.RECOVERED && agent2Proposal.proposedAction === 'attempt_recovery')
        ? parseFloat(transaction.amount)
        : 0,
      currency: transaction.currency || 'INR',
      details: {
        originalEventId,
        guardrailDecision: policyResult.decision,
        guardrailReason: policyResult.reason,
        appliedRules: policyResult.appliedRules,
        ruleId: policyResult.ruleId,
        policyVersion: policyResult.policyVersion,
        agent1Recommendation: agent1Analysis.recommendation,
        agent2ProposedAction: agent2Proposal.proposedAction,
        agentConfidence: agent2Proposal.confidence,
        mlScore: mlPrediction.probability,
        mlReasonCodes: mlPrediction.reason_codes,
        toolExecutionSuccess: executionResult ? executionResult.success : null,
        toolOutput: ObservabilityService.sanitizeForAudit(executionResult?.output || {}),
      },
      version: 1,
    };

    pipelineSpan.setAttribute('policy.decision', policyResult.decision);
    pipelineSpan.setAttribute('recovery.outcome', outcomeStatus);
    pipelineSpan.setAttribute('agent.action', agent2Proposal.proposedAction);

    return {
      transaction,
      customer,
      mlPrediction,
      agent1Analysis,
      agent2Proposal,
      policyResult,
      guardrailCheck: policyResult,
      policyCheck: policyResult,
      decision,
      executionResult,
      outcomeStatus,
      outcomeEventType,
      outcomePayload,
      durationMs: totalDurationMs,
    };
    });
  }

  /**
   * Records an execution-gate refusal consistently across every store, without rewriting history:
   *  - action record   -> 'skipped', with the gate's rule and reason
   *  - decision        -> 'blocked', no final action, + executionGate { ruleId, reason, nextEligibleAt }
   *                       (the original policy evaluation stays as recorded)
   *  - audit trail     -> a recovery_blocked event from stage 'execution_gate' (no "action executed")
   *  - outcome         -> RECOVERY_FAILED / BLOCKED, so reconciliation also lands on 'blocked'
   */
  static async recordExecutionGateRejection({ decision, transaction, eventId, actionRecord, executionResult, policyResult, proposedAction }) {
    const output = executionResult.output || {};
    const executionGate = {
      stage: 'execution_gate',
      rejected: true,
      ruleId: output.ruleId || null,
      reason: output.reason || executionResult.error || 'Execution refused by recovery controls',
      nextEligibleAt: output.nextEligibleAt || null,
      proposedAction,
      policyDecisionAtEvaluation: policyResult.decision,
      rejectedAt: new Date().toISOString(),
    };

    if (actionRecord?.id) {
      await updateActionResult(actionRecord.id, 'skipped', ObservabilityService.sanitizeForAudit(output));
    }
    const updated = await markDecisionExecutionRejected(decision.id, executionGate);

    orchestratorLogger.warn('execution_gate_rejected', {
      event: 'execution_gate_rejected',
      caseId: decision.id,
      ruleId: executionGate.ruleId,
      proposedAction,
      nextEligibleAt: executionGate.nextEligibleAt,
    });

    await ObservabilityService.recordLifecycleEvent({
      transactionId: transaction.id,
      caseId: decision.id,
      eventId,
      eventType: AUDIT_EVENT_TYPES.RECOVERY_BLOCKED,
      details: {
        stage: 'execution_gate',
        primaryRuleId: executionGate.ruleId,
        reasons: [executionGate.reason],
        nextEligibleAt: executionGate.nextEligibleAt,
        proposedAction,
        policyDecisionAtEvaluation: policyResult.decision,
      },
    });

    return {
      decision: updated || { ...decision, status: 'blocked', finalAction: null },
      outcomeEventType: EVENT_TYPES.RECOVERY_FAILED,
      outcomeStatus: OUTCOME_TYPES.BLOCKED,
    };
  }
}
