/**
 * Crash-safe execution of one claimed `recovery_pipeline` event (payment-events topic).
 *
 * Shared by the Kafka consumer (first delivery, in-process retries, redelivery after an expired lease)
 * and the lease sweeper (kafka/lease-sweeper.worker.js). Before doing anything it looks at what an
 * earlier run of the SAME event already made durable, and never repeats an external action:
 *
 *   ledger checkpoint holds the outcome payload  -> republish that payload (same eventId), complete
 *   the event already has a case (unique index)  -> finish from that case:
 *       decision not executing / action finished -> rebuild the outcome from the case, publish, complete
 *       payment action never reached the gateway -> proven by taking the cooldown slot first (fence);
 *                                                   recorded as interrupted (blocked), nothing charged
 *       action started, result unknown           -> 'reconciliation_required': no retry, no DLQ, a human
 *                                                   decides; nothing is charged again
 *   no case yet                                  -> nothing durable happened: run the pipeline. A second
 *                                                   concurrent run cannot create a second case.
 *
 * Crash windows covered (see docs/kafka-idempotency.md, "Expired leases"):
 *   before any action, after the external action but before its result was stored, during outcome
 *   publishing (stable outcome eventId), and during the final ledger completion.
 */
import crypto from 'crypto';
import { pool } from '../../db/index.js';
import { getCustomerStats, getTransactionById } from '../../db/queries/transactions.queries.js';
import { markDecisionExecutionRejected } from '../../db/queries/decisions.queries.js';
import {
  CONSUMERS,
  checkpointEvent,
  completeEvent,
  findPriorPipelineRun,
  getProcessedEvent,
  markReconciliationRequired,
} from '../../db/queries/processed-events.queries.js';
import { RecoveryOrchestrator, PipelineEventAlreadyHasCaseError } from '../../services/recovery/recovery.orchestrator.js';
import { ObservabilityService, AUDIT_EVENT_TYPES } from '../../services/observability/observability.service.js';
import { COOLDOWN_ACTIONS } from '../../services/policy/policy.types.js';
import { EVENT_TYPES, OUTCOME_TYPES, classifyToolOutcome } from '../schemas/events.schema.js';
import { publishOutcomeEvent } from '../producer.js';
import { logger } from '../../services/logger/index.js';
import { metrics } from '../../services/metrics/index.js';

const runnerLogger = logger.withComponent('recovery_pipeline_runner');

export const RULE_EXECUTION_INTERRUPTED = 'RULE_EXECUTION_INTERRUPTED';

export const RESOLUTIONS = Object.freeze({
  PROCESSED: 'processed', // pipeline ran in this call
  REPUBLISHED: 'republished', // a checkpointed outcome was published again (same eventId)
  FINALIZED: 'finalized', // finished from the case an earlier run created; nothing re-executed
  INTERRUPTED: 'interrupted', // earlier run stopped before its action executed; recorded, not executed
  RECONCILIATION_REQUIRED: 'reconciliation_required', // unknown external result; parked for a human
  CONCURRENT_OWNER: 'concurrent_owner', // another live run of the event owns its case
  NOT_OWNED: 'not_owned', // the ledger row is no longer ours to finish (completed / parked elsewhere)
});

/**
 * Deterministic UUID (version-5 layout, SHA-256 based) for an id derived from another id, e.g. the
 * outcome event of a pipeline event. Re-running or re-publishing yields the same id, so the outcome
 * consumer's ledger de-duplicates it.
 */
export function deriveEventId(namespace, sourceId) {
  const bytes = crypto.createHash('sha256').update(`${namespace}:${sourceId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const outcomeEventIdFor = (pipelineEventId) => deriveEventId('recovery_pipeline.outcome', pipelineEventId);

const CONSUMER = CONSUMERS.RECOVERY_PIPELINE;

/**
 * Runs or resumes one claimed event.
 *
 * @param {Object} ctx
 * @param {{ eventId: string, transactionId: string, customerId?: string }} ctx.event
 * @param {boolean} [ctx.freshClaim] true when this call's claim created the ledger row (nothing can
 *   exist yet, so the prior-run lookups are skipped)
 * @param {Object} [ctx.transaction] / [ctx.customer] authoritative rows if already loaded
 * @param {string} [ctx.source] 'consumer' | 'redelivery' | 'sweeper' (metrics / audit)
 * @param {Object} [ctx.deps] { orchestrator, publishOutcome } (injectable for tests)
 * @param {Object} [ctx.hooks] { checkpoint(stage, info) } test seam (crash simulation)
 * @param {Object} [ctx.orchestratorOptions] extra RecoveryOrchestrator options (tests)
 * @returns {Promise<Object>} { resolution, completed, decisionId?, outcomePayload?, orchestration? }
 */
export async function runPipelineEvent(ctx) {
  const deps = { orchestrator: RecoveryOrchestrator, publishOutcome: publishOutcomeEvent, ...(ctx.deps || {}) };
  const eventId = ctx.event.eventId;
  const outcomeEventId = outcomeEventIdFor(eventId);
  ctx.stage = ctx.stage || 'claimed';

  if (!ctx.freshClaim) {
    const row = await getProcessedEvent(CONSUMER, eventId);
    if (!row || row.status !== 'processing') {
      return { resolution: RESOLUTIONS.NOT_OWNED, completed: row?.status === 'completed', ledgerStatus: row?.status || null };
    }

    // 1. Crash during outcome publishing / final completion: the outcome was checkpointed first.
    if (row.result?.outcomePayload) {
      ctx.stage = 'outcome_checkpointed';
      return finishWithOutcome(ctx, deps, row.result.outcomePayload, RESOLUTIONS.REPUBLISHED, {
        caseId: row.result.caseId || row.result.outcomePayload.caseId,
      });
    }

    // 2. Crash after the case was created: finish from it, never run the pipeline again.
    const prior = await findPriorPipelineRun(eventId, row.first_seen_at);
    if (prior) {
      ctx.stage = 'decision_persisted';
      return resumeFromCase(ctx, deps, prior, outcomeEventId);
    }
  }

  // 3. Nothing durable yet (crash before the case existed, or a first delivery): run the pipeline.
  let transaction = ctx.transaction;
  let customer = ctx.customer;
  if (!transaction) {
    const data = await getTransactionById(ctx.event.transactionId);
    if (!data) {
      const err = new Error(`Transaction ${ctx.event.transactionId} not found in PostgreSQL`);
      err.code = 'TRANSACTION_NOT_FOUND';
      err.isEntityMissing = true;
      throw err;
    }
    ({ transaction, customer } = data);
  }

  // Tenant attribution while the event is in flight (lets a merchant-scoped sweeper find it).
  await checkpointEvent({ consumer: CONSUMER, eventId, result: {}, transactionId: transaction.id, merchantId: transaction.merchantId || null });

  const userHooks = ctx.hooks || {};
  let orchestration;
  try {
    const customerStats = await getCustomerStats(customer.id);
    orchestration = await deps.orchestrator.orchestrateRecovery({
      transaction,
      customer,
      customerStats,
      originalEventId: eventId,
      options: {
        ...(ctx.orchestratorOptions || {}),
        pipelineEventId: eventId,
        outcomeEventId,
        hooks: {
          checkpoint: async (stage, info) => {
            ctx.stage = stage;
            if (typeof userHooks.checkpoint === 'function') await userHooks.checkpoint(stage, info);
          },
        },
      },
    });
  } catch (err) {
    if (err instanceof PipelineEventAlreadyHasCaseError) {
      runnerLogger.warn('pipeline_event_owned_by_other_run', { eventId, source: ctx.source });
      return { resolution: RESOLUTIONS.CONCURRENT_OWNER, completed: false };
    }
    throw err;
  }
  ctx.stage = 'pipeline_finished';

  const finished = await finishWithOutcome(ctx, deps, orchestration.outcomePayload, RESOLUTIONS.PROCESSED, {
    caseId: orchestration.decision.id,
    guardrailDecision: orchestration.policyResult.decision,
    outcome: orchestration.outcomeStatus,
  });
  return { ...finished, orchestration, transaction, customer };
}

/**
 * Audit record of a recovered (taken-over) event, appended to the payment's message trail. Used by the
 * lease sweeper and by a consumer redelivery that took over an expired claim.
 */
export async function recordLeaseRecoveryAudit({ event, source, attempt, run }) {
  if (!event?.transactionId || !run) return;
  await ObservabilityService.recordLifecycleEvent({
    transactionId: event.transactionId,
    caseId: run.decisionId || null,
    eventId: event.eventId,
    eventType: 'event_lease_recovered',
    level: run.resolution === RESOLUTIONS.RECONCILIATION_REQUIRED ? 'WARN' : 'INFO',
    details: {
      channel: 'system_recovery',
      consumer: CONSUMER,
      recoveredBy: source,
      attempt,
      resolution: run.resolution,
      completed: !!run.completed,
      outcomeEventId: run.outcomePayload?.eventId || null,
    },
  }).catch(() => {});
}

/** Checkpoint -> publish -> complete. Every step is safe to repeat. */
async function finishWithOutcome(ctx, deps, outcomePayload, resolution, extra = {}) {
  const eventId = ctx.event.eventId;
  const hook = async (stage) => {
    ctx.stage = stage;
    if (typeof ctx.hooks?.checkpoint === 'function') await ctx.hooks.checkpoint(stage, { outcomeEventId: outcomePayload?.eventId });
  };

  if (outcomePayload && ctx.stage !== 'outcome_checkpointed') {
    // Durable BEFORE publishing: a crash from here on republishes this exact payload.
    await checkpointEvent({
      consumer: CONSUMER,
      eventId,
      transactionId: outcomePayload.transactionId,
      result: { outcomePayload, caseId: extra.caseId || outcomePayload.caseId, outcomeEventId: outcomePayload.eventId },
    });
    await hook('outcome_checkpointed');
  }

  if (outcomePayload) {
    await deps.publishOutcome(outcomePayload);
    await hook('outcome_published');
  }

  const completed = await completeEvent({
    consumer: CONSUMER,
    eventId,
    transactionId: outcomePayload?.transactionId || ctx.event.transactionId,
    merchantId: extra.merchantId || null,
    result: {
      caseId: extra.caseId || outcomePayload?.caseId || null,
      outcomeEventId: outcomePayload?.eventId || null,
      ...(extra.guardrailDecision ? { guardrailDecision: extra.guardrailDecision } : {}),
      outcome: extra.outcome || outcomePayload?.outcome || null,
      resolution,
      ...(ctx.source && ctx.source !== 'consumer' ? { recoveredBy: ctx.source } : {}),
    },
  });
  ctx.stage = 'completed';
  return { resolution, completed, decisionId: extra.caseId || outcomePayload?.caseId || null, outcomePayload };
}

/** Finishes an event whose case an earlier run already created. Never re-executes an action. */
async function resumeFromCase(ctx, deps, prior, outcomeEventId) {
  const { decision, actions } = prior;
  const pendingAction = actions.find((a) => a.status === 'pending') || null;
  const executing = decision.status === 'executed';

  if (executing && (pendingAction || actions.length === 0)) {
    const toolName = pendingAction?.tool_name || decision.recommended_action;
    if (COOLDOWN_ACTIONS.includes(toolName)) {
      // Fence: take the payment's attempt slot ourselves unless an attempt was stamped after this
      // case/action was created. The execution gate stamps the same column (one UPDATE, row-locked)
      // right before a charge, so exactly one of {the original run's charge, this fence} can win.
      // Timestamps are compared inside PostgreSQL (microsecond precision, database clock).
      const { rows } = await pool.query(
        `UPDATE transactions t
            SET last_recovery_attempt_at = now()
          WHERE t.id = $1
            AND (t.last_recovery_attempt_at IS NULL
                 OR t.last_recovery_attempt_at < COALESCE((SELECT a.executed_at FROM actions a WHERE a.id = $2),
                                                          (SELECT d.created_at FROM decisions d WHERE d.id = $3)))
      RETURNING t.id`,
        [decision.transaction_id, pendingAction?.id || null, decision.id]
      );
      if (rows.length === 1) return recordInterrupted(ctx, deps, prior, pendingAction, outcomeEventId);
      return parkForReconciliation(ctx, prior, pendingAction, {
        reason: `A ${toolName} attempt passed the execution gate (attempt stamped after the action was created) but its result was never recorded. The charge may have happened; it is not retried automatically.`,
        evidence: {
          transactionStatus: decision.transaction_status,
          lastRecoveryAttemptAt: decision.last_recovery_attempt_at,
          actionCreatedAt: pendingAction?.executed_at || null,
          idempotencyKey: pendingAction?.tool_params?.idempotencyKey || null,
        },
      });
    }
    if (!pendingAction) return recordInterrupted(ctx, deps, prior, null, outcomeEventId);
    return parkForReconciliation(ctx, prior, pendingAction, {
      reason: `The ${toolName} action was started but its result was never recorded; it is not repeated automatically.`,
      evidence: { actionCreatedAt: pendingAction.executed_at, idempotencyKey: pendingAction.tool_params?.idempotencyKey || null },
    });
  }

  const outcomePayload = buildOutcomeFromCase(prior, ctx.event.eventId, outcomeEventId);
  return finishWithOutcome(ctx, deps, outcomePayload, RESOLUTIONS.FINALIZED, {
    caseId: decision.id,
    merchantId: decision.merchant_id,
    outcome: outcomePayload?.outcome || null,
  });
}

/** The earlier run stopped before its action reached the gateway: record it; nothing was executed. */
async function recordInterrupted(ctx, deps, prior, pendingAction, outcomeEventId) {
  const { decision } = prior;
  const reason = 'The worker processing this event stopped before the action ran; it was not executed. The payment stays open for later recovery.';
  if (pendingAction) {
    await pool.query(
      `UPDATE actions
          SET status = 'skipped',
              result = COALESCE(result, '{}'::jsonb) || $2::jsonb
        WHERE id = $1 AND status = 'pending'`,
      [pendingAction.id, JSON.stringify({ interrupted: true, ruleId: RULE_EXECUTION_INTERRUPTED, reason, recoveredBy: ctx.source })]
    );
  }
  const executionGate = {
    stage: 'lease_recovery',
    rejected: true,
    ruleId: RULE_EXECUTION_INTERRUPTED,
    reason,
    nextEligibleAt: null,
    proposedAction: decision.recommended_action,
    policyDecisionAtEvaluation: decision.guardrail_result,
    rejectedAt: new Date().toISOString(),
  };
  await markDecisionExecutionRejected(decision.id, executionGate);
  await ObservabilityService.recordLifecycleEvent({
    transactionId: decision.transaction_id,
    caseId: decision.id,
    eventId: ctx.event.eventId,
    eventType: AUDIT_EVENT_TYPES.RECOVERY_BLOCKED,
    details: {
      stage: 'lease_recovery',
      primaryRuleId: RULE_EXECUTION_INTERRUPTED,
      reasons: [reason],
      proposedAction: decision.recommended_action,
      actionId: pendingAction?.id || null,
      recoveredBy: ctx.source,
    },
  });

  const outcomePayload = baseOutcome(prior, ctx.event.eventId, outcomeEventId, {
    eventType: EVENT_TYPES.RECOVERY_FAILED,
    outcome: OUTCOME_TYPES.BLOCKED,
    details: { executionGate },
  });
  return finishWithOutcome(ctx, deps, outcomePayload, RESOLUTIONS.INTERRUPTED, {
    caseId: decision.id,
    merchantId: decision.merchant_id,
    outcome: OUTCOME_TYPES.BLOCKED,
  });
}

/** Unknown external result: park the event and the action for a human. No outcome, no retry. */
async function parkForReconciliation(ctx, prior, pendingAction, { reason, evidence }) {
  const { decision } = prior;
  const note = {
    reason,
    caseId: decision.id,
    actionId: pendingAction?.id || null,
    toolName: pendingAction?.tool_name || decision.recommended_action,
    detectedBy: ctx.source,
    detectedAt: new Date().toISOString(),
    evidence,
  };
  if (pendingAction) {
    await pool.query(
      `UPDATE actions
          SET status = 'reconciliation_required',
              result = COALESCE(result, '{}'::jsonb) || $2::jsonb
        WHERE id = $1 AND status = 'pending'`,
      [pendingAction.id, JSON.stringify({ reconciliation: note })]
    );
  }
  const parked = await markReconciliationRequired({
    consumer: CONSUMER,
    eventId: ctx.event.eventId,
    result: { caseId: decision.id, reconciliation: note },
    error: reason,
  });
  await ObservabilityService.recordLifecycleEvent({
    transactionId: decision.transaction_id,
    caseId: decision.id,
    eventId: ctx.event.eventId,
    eventType: 'reconciliation_required',
    level: 'WARN',
    details: { channel: 'system_reconciliation', ...note },
  });
  metrics.recordEventReconciliationRequired(note.toolName);
  runnerLogger.warn('event_reconciliation_required', { eventId: ctx.event.eventId, caseId: decision.id, actionId: note.actionId, reason });
  return { resolution: RESOLUTIONS.RECONCILIATION_REQUIRED, completed: false, parked, decisionId: decision.id, reconciliation: note };
}

function baseOutcome(prior, pipelineEventId, outcomeEventId, { eventType, outcome, details = {} }) {
  const { decision, actions } = prior;
  const action = actions[actions.length - 1] || null;
  const toolName = action?.tool_name || decision.recommended_action;
  return {
    eventId: outcomeEventId,
    eventType,
    occurredAt: new Date().toISOString(),
    transactionId: decision.transaction_id,
    caseId: decision.id,
    customerId: decision.customer_id || undefined,
    outcome,
    toolName,
    recoveredAmount: outcome === OUTCOME_TYPES.RECOVERED && toolName === 'attempt_recovery' ? parseFloat(decision.amount) : 0,
    currency: decision.currency || 'INR',
    details: {
      originalEventId: pipelineEventId,
      guardrailDecision: decision.guardrail_result,
      ruleId: decision.agent_analyst_response?.policy?.primaryRuleId || null,
      toolExecutionSuccess: action ? action.status === 'success' : null,
      toolOutput: ObservabilityService.sanitizeForAudit(action?.result || {}),
      recoveredFromInterruptedRun: true,
      ...details,
    },
    version: 1,
  };
}

/** Rebuilds the outcome an interrupted run would have published, from its stored case + action. */
export function buildOutcomeFromCase(prior, pipelineEventId, outcomeEventId) {
  const { decision, actions } = prior;
  const action = actions[actions.length - 1] || null;
  let shape = null;
  if (decision.status === 'pending_review' || decision.status === 'superseded') {
    shape = { eventType: EVENT_TYPES.RECOVERY_SCHEDULED, outcome: OUTCOME_TYPES.PENDING_REVIEW };
  } else if (decision.status === 'blocked') {
    shape = { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.BLOCKED };
  } else if (decision.status === 'executed' && action) {
    if (action.status === 'success') {
      const c = classifyToolOutcome(action.tool_name);
      shape = { eventType: c.eventType, outcome: c.outcome };
    } else if (action.status === 'failed') {
      shape = { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.FAILED };
    } else if (action.status === 'skipped') {
      shape = { eventType: EVENT_TYPES.RECOVERY_FAILED, outcome: OUTCOME_TYPES.BLOCKED };
    }
  }
  // Any other state means a person (or reconciliation) already moved the case on: publish nothing.
  return shape ? baseOutcome(prior, pipelineEventId, outcomeEventId, shape) : null;
}
