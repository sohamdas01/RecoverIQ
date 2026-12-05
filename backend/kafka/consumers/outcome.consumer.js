import { createConsumer } from '../kafka.client.js';
import { config } from '../../services/config/index.js';
import {
  EVENT_TYPES,
  OUTCOME_TYPES,
  deserializeEvent,
  validateOutcomeEvent,
} from '../schemas/events.schema.js';
import { db } from '../../db/index.js';
import { transactions, decisions, actions, messages } from '../../../drizzle/schema.js';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { supersedeStaleReviews, TERMINAL_TRANSACTION_STATUSES } from '../../db/queries/decisions.queries.js';
import { hasIdempotencyMarker, setIdempotencyMarker } from '../../redis/redis.client.js';
import {
  CONSUMERS,
  claimProvenanceRejectedInTransaction,
  getProcessedEvent,
  markDeadLettered,
  recordCompletedInTransaction,
} from '../../db/queries/processed-events.queries.js';
import {
  isTransientError,
  classifyError,
  executeWithRetry,
  routeToDlq,
} from '../dlq.service.js';
import {
  logger,
  runWithCorrelationContext,
  updateCorrelationContext,
  sanitizeCorrelationId,
} from '../../services/logger/index.js';
import { metrics } from '../../services/metrics/index.js';
import { withSpan, extractTraceContext, kafkaHeaderGetter } from '../../services/observability/tracing.service.js';
import { SpanKind } from '@opentelemetry/api';
import {
  PROVENANCE_ERROR_CODE,
  PROVENANCE_FAILURE_TYPE,
  PaymentProvenanceError,
  claimedPaymentReference,
  evaluateRecoveredProvenance,
  isProvenanceRejection,
  loadVerifiedWebhookDeliveries,
  lockClaimedOrder,
  rejectionFingerprint,
  resolveAttributedCase,
} from './payment-provenance.js';

const consumerLogger = logger.withComponent('outcome_consumer');

let outcomeConsumerInstance = null;
let isRunning = false;

function getHeaderStr(headers, key) {
  if (!headers || headers[key] === undefined || headers[key] === null) return undefined;
  const val = headers[key];
  return Buffer.isBuffer(val) ? val.toString('utf-8') : String(val);
}

/**
 * Lifecycle invariants for an outcome event, applied to the CURRENT (row-locked) state:
 * - 'recovered' is final. A late, duplicate or out-of-order outcome from any case (failed, blocked,
 *   escalated, pending review...) never moves a recovered payment back to unpaid.
 * - 'abandoned' can only move on to 'recovered' (the customer paid after all).
 * - A case closed as 'superseded' stays closed.
 * - A late pending-review outcome never re-opens a case that has already been decided (executed,
 *   blocked, rejected, modified): putting it back in the review queue could lead to a second charge.
 * Everything else is applied as requested (existing behaviour for open payments).
 */
export function settleOutcomeStatuses({
  currentTransactionStatus,
  currentDecisionStatus,
  requestedTransactionStatus,
  requestedDecisionStatus,
  isPendingReview = false,
}) {
  let transactionStatus = requestedTransactionStatus;
  if (currentTransactionStatus === 'recovered') transactionStatus = 'recovered';
  else if (currentTransactionStatus === 'abandoned' && requestedTransactionStatus !== 'recovered') transactionStatus = 'abandoned';

  let decisionStatus = requestedDecisionStatus;
  if (currentDecisionStatus === 'superseded') decisionStatus = 'superseded';
  else if (isPendingReview && currentDecisionStatus !== 'pending_review') decisionStatus = currentDecisionStatus;

  return { transactionStatus, decisionStatus };
}

/**
 * Action lifecycle (actions.status): 'pending' -> 'success' | 'failed' | 'skipped' (refused by a gate,
 * e.g. RULE_DIRECT_RETRY_DISABLED, or interrupted) | 'reconciliation_required' (unknown external
 * result, parked for a human). The last three are final: an outcome never turns them into 'success'.
 */
const FINAL_NON_SUCCESS_ACTION_STATUSES = ['skipped', 'failed', 'reconciliation_required'];

/**
 * A verified payment is linked only to an action that already completed successfully: the case's
 * persisted final action (e.g. the send_recovery_message whose link the customer paid through).
 * It is never evidence for the result of another tool, nor for a 'pending' action whose result is
 * unknown (owned by lease recovery / reconciliation), and it never upgrades a refused, failed or
 * parked action.
 */
const PAYMENT_LINKABLE_ACTION_STATUSES = ['success'];

/**
 * For a recovered outcome: the action of the credited case that the payment is linked to, decided only
 * by persisted data (the case's persisted final action and the action's persisted tool and status).
 * Latest first, with a stable tie-breaker; row-locked (after the decision, as before). Null when none
 * qualifies: nothing is then created or marked successful.
 */
async function lockPaymentLinkedAction(tx, { decisionId, finalAction }) {
  if (!decisionId || !finalAction) return null;
  const [row] = await tx.select().from(actions)
    .where(and(
      eq(actions.decisionId, decisionId),
      eq(actions.toolName, finalAction),
      inArray(actions.status, PAYMENT_LINKABLE_ACTION_STATUSES),
    ))
    .orderBy(desc(actions.executedAt), desc(actions.id))
    .limit(1)
    .for('update');
  return row || null;
}

/**
 * For any other outcome (published by RecoverIQ's own pipeline): the case's action for the outcome's
 * tool, latest first, with a stable tie-breaker; otherwise the case's latest action. Row-locked.
 */
async function lockOutcomeAction(tx, { decisionId, toolName }) {
  if (!decisionId) return null;
  const [row] = await tx.select().from(actions)
    .where(eq(actions.decisionId, decisionId))
    .orderBy(desc(sql`(${actions.toolName} = ${toolName ?? null}) IS TRUE`), desc(actions.executedAt), desc(actions.id))
    .limit(1)
    .for('update');
  return row || null;
}

/**
 * The reconciliation audit already written for this genuine Razorpay payment, if any (keyed on the
 * persisted payment id from the verified provenance). Called while the payment's transactions row is
 * locked FOR UPDATE: every reconciliation of a payment (and the webhook settling it) takes that lock
 * (the outcome consumer right after the order row), so two outcomes for one payment run one after
 * the other and the second sees the first's committed audit (READ COMMITTED: each statement reads the
 * latest committed rows).
 */
async function findPaymentReconciliationAudit(tx, { transactionId, razorpayPaymentId }) {
  const [row] = await tx.select({ id: messages.id, details: messages.details }).from(messages)
    .where(and(
      eq(messages.transactionId, transactionId),
      eq(messages.eventTaken, 'resolved'),
      sql`${messages.details} -> 'paymentProvenance' ->> 'razorpayPaymentId' = ${razorpayPaymentId}`,
    ))
    .orderBy(messages.createdAt, messages.id)
    .limit(1);
  return row || null;
}

/**
 * Transaction metadata keys an outcome reconciliation owns. Read back by the application:
 * recoveredAmount (revenue figures, tests), lastOutcomeEventId and lastOutcomeType (ask.service's
 * payment-history explanation); lastReconciledAt is the matching timestamp. Each value comes from the
 * schema-validated event envelope (UUID eventId, enum eventType), the server clock, or persisted state.
 */
export const OUTCOME_METADATA_KEYS = Object.freeze(['recoveredAmount', 'lastOutcomeEventId', 'lastOutcomeType', 'lastReconciledAt']);

/**
 * Payment facts a recovered outcome records, all read from the verified, persisted Razorpay rows
 * (payment-provenance.js), never from the event.
 */
export const VERIFIED_PAYMENT_METADATA_KEYS = Object.freeze([
  'source', 'webhookEvent', 'webhookEventId', 'razorpayOrderId', 'razorpayPaymentId', 'amount', 'currency',
]);

/**
 * P2-3: the keys an outcome reconciliation writes into transactions.metadata (merged over the existing
 * metadata, which is otherwise left exactly as stored).
 *
 * The event's details are never merged. They are a free-form record supplied by the event's publisher,
 * and nothing reads them back from the transaction; merged, they could overwrite fields that trusted
 * writers own (razorpayPaymentId/razorpayOrderId and the payment error from the Razorpay webhook,
 * recoveredVia, checkoutPaid, fraudFlag read by the policy guardrail and the GenAI agents), add
 * prototype-related keys (__proto__, constructor) or nested structures, and make every write as large
 * as the event. The patch is a fixed set of keys with scalar values, so it is deterministic and bounded:
 *  - every outcome: OUTCOME_METADATA_KEYS. A non-recovered outcome keeps the stored recoveredAmount
 *    (unchanged revenue logic);
 *  - a recovered outcome, in addition: VERIFIED_PAYMENT_METADATA_KEYS from its verified provenance
 *    (unchanged recovered-outcome handling).
 *
 * @param {Object} p
 * @param {Object} p.event                      the schema-validated outcome event
 * @param {Object|null} p.existingMetadata      the row-locked transaction's stored metadata
 * @param {Object|null} [p.verifiedPaymentDetails] verified payment facts (recovered outcomes only)
 * @param {number} [p.recoveredAmount]          verified amount (recovered outcomes only)
 * @param {string} p.reconciledAt               ISO timestamp from the server clock
 * @returns {Object} the patch (own, enumerable, scalar-valued keys only)
 */
export function buildOutcomeMetadataPatch({ event, existingMetadata, verifiedPaymentDetails = null, recoveredAmount = 0, reconciledAt }) {
  const patch = {};
  if (verifiedPaymentDetails) {
    for (const key of VERIFIED_PAYMENT_METADATA_KEYS) patch[key] = verifiedPaymentDetails[key] ?? null;
  }
  patch.recoveredAmount = verifiedPaymentDetails ? recoveredAmount : (existingMetadata?.recoveredAmount || 0);
  patch.lastOutcomeEventId = event.eventId;
  patch.lastOutcomeType = event.eventType;
  patch.lastReconciledAt = reconciledAt;
  return patch;
}

/**
 * A 'recovered' outcome with no verified Razorpay payment behind it (see payment-provenance.js).
 * Its reconciliation transaction has rolled back, so the payment, case, action and revenue are exactly
 * as they were. Following the consumer's DLQ conventions:
 *  1. route it to the DLQ (failureType 'payment_provenance_rejected'). If that fails the error
 *     propagates and the offset is NOT committed, so Kafka redelivers and nothing is lost;
 *  2. mark it dead-lettered in the processed_events ledger, with failureType
 *     'payment_provenance_rejected' and a fingerprint of the rejection;
 *  3. append an audit record with the reason and the checks that failed;
 *  4. commit the offset.
 *
 * Such a rejection is NOT final for the eventId (P2-1): every later delivery of that eventId is
 * checked against the database again, and applied if a verified payment now backs it (the ledger row
 * is then claimed atomically, see claimProvenanceRejectedInTransaction). So a forged outcome that used
 * a genuine payment's deterministic eventId first cannot suppress the genuine one. An identical
 * redelivery that still fails is recognised by its fingerprint and only has its offset committed: no
 * second DLQ record or audit entry, and nothing is ever applied, so it cannot loop or double-count.
 */
async function rejectUnprovenRecoveredOutcome({ err, event, rawPayload, topic, partition, message, consumer, startTime }) {
  const fingerprint = rejectionFingerprint(event, err.failedChecks);
  const rejection = {
    reason: err.message,
    failedChecks: err.failedChecks,
    claimed: { ...err.claimed, recoveredAmount: event.recoveredAmount ?? null, currency: event.currency || null },
    fingerprint,
  };

  const prior = await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, event.eventId);
  if (isProvenanceRejection(prior) && prior.result?.rejection?.fingerprint === fingerprint) {
    metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
    consumerLogger.warn('recovered_outcome_rejected_again_no_payment_provenance', {
      eventId: event.eventId,
      transactionId: event.transactionId,
      failedChecks: err.failedChecks,
      dlqEventId: prior.result?.dlqEventId || null,
    });
    if (consumer) {
      await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
    }
    return {
      success: false,
      rejected: true,
      duplicateRejection: true,
      routedToDlq: false,
      failureType: PROVENANCE_FAILURE_TYPE,
      reason: err.message,
      failedChecks: err.failedChecks,
      dlqEventId: prior.result?.dlqEventId || null,
      eventId: event.eventId,
      caseId: event.caseId,
      transactionId: event.transactionId,
    };
  }

  metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
  metrics.recordDlqRouted(topic, PROVENANCE_FAILURE_TYPE);
  consumerLogger.error('recovered_outcome_rejected_no_payment_provenance', {
    eventId: event.eventId,
    caseId: event.caseId,
    transactionId: event.transactionId,
    failedChecks: err.failedChecks,
    isReplay: Boolean(rawPayload?.isReplay),
  });

  const dlqResult = await routeToDlq({
    topic,
    partition,
    offset: message.offset,
    error: err,
    failureType: PROVENANCE_FAILURE_TYPE,
    retryCount: 0,
    originalPayload: rawPayload || event,
    originalEventId: event.eventId,
    transactionId: event.transactionId,
    customerId: event.customerId,
  });

  await markDeadLettered({
    consumer: CONSUMERS.OUTCOME_RECONCILER,
    eventId: event.eventId,
    transactionId: event.transactionId,
    topic,
    partition,
    offset: message.offset,
    result: { dlqEventId: dlqResult.eventId, failureType: PROVENANCE_FAILURE_TYPE, rejection },
  });

  await db.insert(messages).values({
    transactionId: event.transactionId,
    eventTaken: 'recovery_outcome_rejected',
    channel: 'system_reconciliation',
    details: {
      caseId: event.caseId,
      outcomeEventId: event.eventId,
      eventType: event.eventType,
      outcome: event.outcome,
      toolName: event.toolName,
      ...rejection,
      dlqEventId: dlqResult.eventId,
      failureType: PROVENANCE_FAILURE_TYPE,
      transactionStatusChanged: false,
      ...(rawPayload?.isReplay ? { isReplay: true, originalEventId: rawPayload.originalEventId || null, replayedFromDlqId: rawPayload.replayedFromDlqId || null } : {}),
      rejectedAt: new Date().toISOString(),
    },
  }).catch((auditErr) => consumerLogger.error('Could not record the recovered-outcome rejection audit', { eventId: event.eventId, error: auditErr.message }));

  if (consumer) {
    await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
  }

  return {
    success: false,
    rejected: true,
    routedToDlq: true,
    failureType: PROVENANCE_FAILURE_TYPE,
    reason: err.message,
    failedChecks: err.failedChecks,
    dlqEventId: dlqResult.eventId,
    eventId: event.eventId,
    caseId: event.caseId,
    transactionId: event.transactionId,
  };
}

/**
 * Process and atomically reconcile a recovery outcome event with PostgreSQL
 */
export async function processOutcomeMessage({ topic, partition, message, consumer, retryConfig = {}, consumerGroup = null, hooks = {} }) {
  const startTime = Date.now();
  let rawPayload = null;
  let ledgerEventId = null; // a valid event identity, recorded as dead-lettered if processing fails
  const headerRequestId = sanitizeCorrelationId(getHeaderStr(message.headers, 'requestId') || getHeaderStr(message.headers, 'x-request-id'));
  const headerCorrelationId = sanitizeCorrelationId(getHeaderStr(message.headers, 'correlationId') || getHeaderStr(message.headers, 'x-correlation-id')) || headerRequestId;
  const headerOriginalEventId = getHeaderStr(message.headers, 'originalEventId');
  const headerReplayEventId = getHeaderStr(message.headers, 'replayEventId');
  let eventId = getHeaderStr(message.headers, 'eventId');
  let transactionId = getHeaderStr(message.headers, 'transactionId');
  let caseId = getHeaderStr(message.headers, 'caseId');

  const initialContext = {
    requestId: headerRequestId,
    correlationId: headerCorrelationId,
    originalEventId: headerOriginalEventId,
    replayEventId: headerReplayEventId,
    eventId,
    transactionId,
    caseId,
  };

  metrics.recordKafkaConsumed(topic, 'outcome-worker-group');

  // Extract W3C trace context from Kafka headers
  const parentTraceContext = extractTraceContext(message.headers, kafkaHeaderGetter);

  return withSpan(`kafka.consume ${topic}`, {
    kind: SpanKind.CONSUMER,
    parentContext: parentTraceContext,
    attributes: {
      'messaging.system': 'kafka',
      'messaging.source': topic,
      'messaging.kafka.partition': partition,
      'messaging.kafka.consumer_group': 'outcome-worker-group',
      'component': 'outcome_consumer',
    },
  }, async (consumerSpan) => {
    return runWithCorrelationContext(initialContext, async () => {

    try {
      // 1. Deserialize message (Poison check)
      const deserialized = deserializeEvent(message.value);
      if (!deserialized.success) {
        metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
        metrics.recordDlqRouted(topic, 'poison_message');
        consumerLogger.error('Deserialization error on outcome event', {
          topic,
          partition,
          offset: message.offset,
          error: deserialized.error,
        });
        const dlqResult = await routeToDlq({
        topic,
        partition,
        offset: message.offset,
        error: new Error(deserialized.error),
        failureType: 'poison_message',
        retryCount: 0,
        originalPayload: message.value ? (Buffer.isBuffer(message.value) ? message.value.toString('utf-8') : String(message.value)) : null,
        originalEventId: eventId,
        transactionId,
      });

      if (consumer) {
        await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
      }
      return { success: false, routedToDlq: true, failureType: 'poison_message', error: deserialized.error, dlqEventId: dlqResult.eventId };
    }

    rawPayload = deserialized.data;
    eventId = rawPayload?.eventId || eventId;
    transactionId = rawPayload?.transactionId || transactionId;
    caseId = rawPayload?.caseId || caseId;

    updateCorrelationContext({
      eventId,
      transactionId,
      caseId,
      customerId: rawPayload?.customerId,
      originalEventId: rawPayload?.originalEventId || headerOriginalEventId,
      replayEventId: rawPayload?.replayEventId || headerReplayEventId,
    });

    // 2. Validate against Zod OutcomeEventSchema contract
    const validation = validateOutcomeEvent(rawPayload);
    if (!validation.success) {
      metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
      metrics.recordDlqRouted(topic, 'schema_validation_error');
      consumerLogger.error('Outcome event contract validation rejected', {
        topic,
        partition,
        offset: message.offset,
        error: validation.errorMessage,
        validationErrors: validation.errors,
      });
      const dlqResult = await routeToDlq({
        topic,
        partition,
        offset: message.offset,
        error: new Error(validation.errorMessage),
        failureType: 'schema_validation_error',
        retryCount: 0,
        originalPayload: rawPayload,
        originalEventId: eventId,
        transactionId,
        customerId: rawPayload?.customerId,
      });

      if (consumer) {
        await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
      }
      return {
        success: false,
        routedToDlq: true,
        failureType: 'schema_validation_error',
        error: validation.errorMessage,
        validationErrors: validation.errors,
        dlqEventId: dlqResult.eventId,
      };
    }

    const event = validation.data;

    // 3. eventId-Level Idempotency. The authoritative check is the processed_events row written INSIDE
    //    the reconciliation transaction (step 6). Here: the Redis marker (written only after a durable
    //    commit) and a read of the ledger skip known duplicates early. Expired Redis keys fall through.
    const idempotencyKey = `idempotency:outcome_processed:${event.eventId}`;
    ledgerEventId = event.eventId;
    const skipDuplicate = async (reason, source, ledgerStatus) => {
      consumerLogger.warn('Duplicate outcome detected, skipping redundant DB reconciliation', {
        eventId: event.eventId,
        caseId: event.caseId,
        transactionId: event.transactionId,
        reason,
        source,
      });
      if (consumer) {
        await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
      }
      return {
        success: true,
        skipped: true,
        reason,
        source,
        ledgerStatus,
        eventId: event.eventId,
        caseId: event.caseId,
        transactionId: event.transactionId,
      };
    };
    if (await hasIdempotencyMarker(idempotencyKey)) {
      ledgerEventId = null;
      return skipDuplicate('duplicate_event_id', 'redis', 'completed');
    }
    const known = await getProcessedEvent(CONSUMERS.OUTCOME_RECONCILER, event.eventId);
    // A provenance rejection is never final for its eventId (P2-1): a recovered outcome with that
    // eventId is checked against the database again below. Every other dead-lettered row is final.
    const recheckRejection = isProvenanceRejection(known)
      && (event.outcome === OUTCOME_TYPES.RECOVERED || event.eventType === EVENT_TYPES.RECOVERY_COMPLETED);
    if (known && !recheckRejection && (known.status === 'completed' || known.status === 'dead_lettered')) {
      ledgerEventId = null;
      if (known.status === 'completed') await setIdempotencyMarker(idempotencyKey, 86400);
      return skipDuplicate(known.status === 'completed' ? 'duplicate_event_id' : 'dead_lettered', 'database', known.status);
    }

    // 4. Bounded Recheck for Authoritative State in PostgreSQL (Correction 1: Account for potential race condition)
    const entityRecheckRetries = retryConfig.entityRecheckRetries !== undefined ? retryConfig.entityRecheckRetries : (config.retry?.entityRecheckRetries || 3);
    const entityRecheckDelayMs = retryConfig.entityRecheckDelayMs !== undefined ? retryConfig.entityRecheckDelayMs : (config.retry?.entityRecheckDelayMs || 100);

    let currentTx = null;
    let currentDecision = null;

    try {
      const state = await executeWithRetry(
        async (attempt) => {
          const [tx] = await db.select().from(transactions).where(eq(transactions.id, event.transactionId)).limit(1);
          if (!tx) {
            const err = new Error(`Transaction ${event.transactionId} not found in PostgreSQL`);
            err.code = 'TRANSACTION_NOT_FOUND';
            err.isEntityMissing = true;
            throw err;
          }

          const [dec] = await db.select().from(decisions).where(eq(decisions.id, event.caseId)).limit(1);
          if (!dec) {
            const err = new Error(`Decision/Case ${event.caseId} not found in PostgreSQL`);
            err.code = 'DECISION_NOT_FOUND';
            err.isEntityMissing = true;
            throw err;
          }

          // The action to reconcile is chosen inside the reconciliation transaction, under row locks.
          return { tx, dec };
        },
        {
          maxRetries: entityRecheckRetries,
          initialDelayMs: entityRecheckDelayMs,
          backoffMultiplier: 1.5,
          jitter: false,
          shouldRetry: (err) => err.isEntityMissing === true || isTransientError(err),
        }
      );

      currentTx = state.tx;
      currentDecision = state.dec;
    } catch (err) {
      if (err.isEntityMissing) {
        metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
        metrics.recordDlqRouted(topic, 'database_error');
        consumerLogger.error(`Entity not found after ${entityRecheckRetries} bounded checks`, {
          error: err.message,
          retryCount: entityRecheckRetries,
        });
        const dlqResult = await routeToDlq({
          topic,
          partition,
          offset: message.offset,
          error: err,
          failureType: 'database_error',
          retryCount: err.retryCount || entityRecheckRetries,
          originalPayload: event,
          originalEventId: event.eventId,
          transactionId: event.transactionId,
          customerId: event.customerId,
        });
        await markDeadLettered({
          consumer: CONSUMERS.OUTCOME_RECONCILER,
          eventId: event.eventId,
          transactionId: event.transactionId,
          result: { dlqEventId: dlqResult.eventId, failureType: 'database_error' },
        });
        ledgerEventId = null;

        if (consumer) {
          await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
        }

        return {
          success: false,
          routedToDlq: true,
          failureType: 'database_error',
          error: err.message,
          dlqEventId: dlqResult.eventId,
        };
      }
      throw err;
    }

    // Record previous states for structured audit logging
    const previousState = {
      transactionStatus: currentTx.status,
      decisionStatus: currentDecision.status,
      actionStatus: 'none', // set from the row-locked action inside the transaction
    };

    // 5. Determine New Reconciled States
    let newTransactionStatus = currentTx.status;
    let newDecisionStatus = currentDecision.status;
    let actionStatus = 'success';
    let eventTaken = 'resolved';

    const isRecovered = event.outcome === OUTCOME_TYPES.RECOVERED || event.eventType === EVENT_TYPES.RECOVERY_COMPLETED;
    const isEscalated = event.outcome === OUTCOME_TYPES.ESCALATED || event.eventType === EVENT_TYPES.RECOVERY_ESCALATED;
    const isAwaitingCustomer = event.outcome === OUTCOME_TYPES.AWAITING_CUSTOMER;
    const isClosed = event.outcome === OUTCOME_TYPES.CLOSED;
    const isPendingReview = event.outcome === OUTCOME_TYPES.PENDING_REVIEW;
    const isBlocked = event.outcome === OUTCOME_TYPES.BLOCKED;
    const isScheduled = event.outcome === OUTCOME_TYPES.SCHEDULED || event.eventType === EVENT_TYPES.RECOVERY_SCHEDULED;
    const isFailed = event.outcome === OUTCOME_TYPES.FAILED || event.eventType === EVENT_TYPES.RECOVERY_FAILED;

    if (isRecovered) {
      newTransactionStatus = 'recovered';
      newDecisionStatus = 'executed';
      actionStatus = 'success';
      eventTaken = 'resolved';
    } else if (isEscalated) {
      newTransactionStatus = 'escalated';
      newDecisionStatus = 'executed';
      actionStatus = 'success';
      eventTaken = 'escalated';
    } else if (isAwaitingCustomer) {
      newTransactionStatus = currentTx.status;
      newDecisionStatus = 'executed';
      actionStatus = 'success';
      eventTaken = 'recovery_link_sent';
    } else if (isClosed) {
      newTransactionStatus = 'abandoned';
      newDecisionStatus = 'executed';
      actionStatus = 'success';
      eventTaken = 'recovery_failed';
    } else if (isPendingReview) {
      newTransactionStatus = currentTx.status;
      newDecisionStatus = 'pending_review';
      actionStatus = 'skipped';
      eventTaken = 'review_queued';
    } else if (isBlocked) {
      newTransactionStatus = 'failed';
      newDecisionStatus = 'blocked';
      actionStatus = 'skipped';
      eventTaken = 'blocked';
    } else if (isScheduled) {
      newTransactionStatus = currentTx.status;
      newDecisionStatus = 'executed';
      actionStatus = 'success';
      eventTaken = 'retry_scheduled';
    } else if (isFailed) {
      newTransactionStatus = 'failed';
      newDecisionStatus = 'executed';
      actionStatus = 'failed';
      eventTaken = 'recovery_attempt_failed';
    }

    // What the event asks for. The lifecycle invariants (settleOutcomeStatuses) are applied below,
    // inside the write transaction, against the row-locked current state.
    const requestedTransactionStatus = newTransactionStatus;
    const requestedDecisionStatus = newDecisionStatus;
    let newState = null;
    let duplicateInTransaction = false;
    let verifiedProvenance = null;
    let caseAttribution = null;
    let paymentAlreadyReconciled = null; // set when this payment was already reconciled by another eventId

    // 6. Atomic Database Transaction with Transient Retry Wrapper & Tracing
    try {
    await withSpan('reconciliation.db', {
      attributes: {
        'component': 'db_reconciliation',
        'db.system': 'postgresql',
      },
    }, async () => {
      await executeWithRetry(
        async (attempt) => {
          await db.transaction(async (tx) => {
            // 6-00. Durable idempotency, atomic with the business writes below: the ledger row commits
            // if and only if they do. A concurrent duplicate blocks on the primary key until this
            // transaction ends, then finds the row and writes nothing.
            const firstApplication = await recordCompletedInTransaction({
              consumer: CONSUMERS.OUTCOME_RECONCILER,
              eventId: event.eventId,
              topic,
              partition,
              offset: message.offset,
              consumerGroup,
              transactionId: event.transactionId,
              merchantId: currentTx.merchantId,
              originalEventId: rawPayload?.isReplay ? (rawPayload.originalEventId || null) : null,
              replayedFromDlqId: rawPayload?.isReplay ? (rawPayload.replayedFromDlqId || null) : null,
              result: { caseId: event.caseId, eventType: event.eventType, outcome: event.outcome },
            }, tx)
              // An earlier delivery of this eventId was rejected for missing provenance: claim that row
              // instead. It stays claimed only if the provenance check below passes and this commits.
              || (isRecovered && await claimProvenanceRejectedInTransaction({
                consumer: CONSUMERS.OUTCOME_RECONCILER,
                eventId: event.eventId,
                failureType: PROVENANCE_FAILURE_TYPE,
                result: { caseId: event.caseId, eventType: event.eventType, outcome: event.outcome },
              }, tx));
            if (!firstApplication) {
              duplicateInTransaction = true;
              return;
            }
            duplicateInTransaction = false;
            paymentAlreadyReconciled = null; // reset on a retried attempt

            // 6-0a. A recovered outcome needs payment provenance: lock the Razorpay order it names
            // first (FOR SHARE; same lock order as the webhook: order, then payment).
            const provenanceOrder = isRecovered ? await lockClaimedOrder(tx, event) : null;

            // 6-0. Re-read the payment and the case under row locks. The snapshot above was taken
            // outside this transaction; another writer (a Razorpay webhook, a concurrent outcome) may
            // have settled the payment since. Deciding against the locked row closes that
            // read-then-write window: a recovered payment can never be overwritten.
            const [lockedTx] = await tx.select().from(transactions).where(eq(transactions.id, event.transactionId)).for('update');
            const [lockedDecision] = await tx.select().from(decisions).where(eq(decisions.id, event.caseId)).for('update');

            // 6-0b. Applied only if it matches a paid order confirmed by a verified Razorpay webhook,
            // checked against the locked rows. Otherwise nothing in this transaction commits (not even
            // the ledger row) and the event is dead-lettered below with the reason.
            if (isRecovered) {
              const evaluation = evaluateRecoveredProvenance({
                event,
                transaction: lockedTx || null,
                decision: lockedDecision || null,
                order: provenanceOrder,
                webhookDeliveries: await loadVerifiedWebhookDeliveries(tx, provenanceOrder),
                attribution: await resolveAttributedCase(tx, provenanceOrder),
              });
              if (!evaluation.verified) throw new PaymentProvenanceError(evaluation, claimedPaymentReference(event));
              verifiedProvenance = evaluation.provenance;
              caseAttribution = evaluation.caseAttribution;
            }
            // P2-2: a verified payment whose case cannot be determined from persisted relationships
            // settles the payment, but credits no case: the event's caseId is not trusted to pick one.
            const creditCase = !caseAttribution || caseAttribution.attributed;
            // The case this outcome is credited to. For a recovered outcome: only the case resolved from
            // persisted relationships by the provenance check (never the event's caseId).
            const creditedCaseId = !creditCase ? null : (isRecovered ? caseAttribution.caseId : event.caseId);
            const baseTx = lockedTx || currentTx;
            const baseDecision = lockedDecision || currentDecision;
            if (isRecovered && creditCase && baseDecision.id !== creditedCaseId) {
              // Unreachable (the provenance check rejects an event naming another case); never write to a
              // case other than the attributed one.
              throw new Error(`Recovered outcome case ${baseDecision.id} is not the attributed case ${creditedCaseId}`);
            }
            previousState.transactionStatus = baseTx.status;
            previousState.decisionStatus = baseDecision.status;

            // 6-0c. One reconciliation per genuine payment. An outcome for a payment that has already been
            // reconciled (a forced replay or any other new eventId carrying the same verified references)
            // changes nothing: no payment, case, action or audit write. Its own ledger row still commits.
            if (isRecovered) {
              const prior = await findPaymentReconciliationAudit(tx, {
                transactionId: event.transactionId,
                razorpayPaymentId: verifiedProvenance.razorpayPaymentId,
              });
              if (prior) {
                paymentAlreadyReconciled = { auditId: prior.id, outcomeEventId: prior.details?.outcomeEventId || null };
                newTransactionStatus = baseTx.status;
                newDecisionStatus = baseDecision.status;
                newState = {
                  transactionStatus: baseTx.status,
                  decisionStatus: baseDecision.status,
                  actionStatus: 'unchanged',
                  caseAttribution,
                  paymentAlreadyReconciled: true,
                };
                return;
              }
            }

            const settled = settleOutcomeStatuses({
              currentTransactionStatus: baseTx.status,
              currentDecisionStatus: baseDecision.status,
              requestedTransactionStatus,
              requestedDecisionStatus,
              isPendingReview,
            });
            newTransactionStatus = settled.transactionStatus;
            newDecisionStatus = creditCase ? settled.decisionStatus : baseDecision.status;

            // The credited case's persisted final action. A recovered outcome never sets it: the tool
            // name it carries is not trusted.
            const persistedFinalAction = creditCase ? (baseDecision.finalAction || null) : null;

            // 6-0d. The action to reconcile, row-locked. Recovered: only the credited case's action for
            // its persisted final action that already succeeded (see lockPaymentLinkedAction). Other
            // outcomes: the case's action for the outcome's tool, latest first.
            let targetAction = null;
            if (creditCase) {
              targetAction = isRecovered
                ? await lockPaymentLinkedAction(tx, { decisionId: creditedCaseId, finalAction: persistedFinalAction })
                : await lockOutcomeAction(tx, { decisionId: creditedCaseId, toolName: event.toolName });
            }
            previousState.actionStatus = targetAction?.status || 'none';
            // An outcome never turns a refused, failed or parked action into a success.
            const actionUpgradeRefused = Boolean(!isRecovered && targetAction && actionStatus === 'success'
              && FINAL_NON_SUCCESS_ACTION_STATUSES.includes(targetAction.status));
            let reconciledActionStatus;
            if (!creditCase) reconciledActionStatus = 'unchanged';
            else if (isRecovered) reconciledActionStatus = targetAction ? targetAction.status : 'unchanged';
            else if (actionUpgradeRefused) reconciledActionStatus = targetAction.status;
            else reconciledActionStatus = actionStatus;

            // For a recovered outcome only verified, persisted payment facts are recorded; the event's
            // details (toolOutput, toolParams, anything else it carries) are not trusted.
            const verifiedPaymentDetails = verifiedProvenance ? {
              source: 'razorpay_webhook',
              webhookEvent: verifiedProvenance.webhookEvent,
              webhookEventId: verifiedProvenance.webhookEventId,
              razorpayOrderId: verifiedProvenance.razorpayOrderId,
              razorpayPaymentId: verifiedProvenance.razorpayPaymentId,
              amount: verifiedProvenance.amountMinor / 100,
              currency: verifiedProvenance.currency,
            } : null;
            const outcomeDetails = verifiedPaymentDetails || event.details || {};
            const recoveredAmount = verifiedProvenance ? verifiedProvenance.amountMinor / 100 : 0;

            newState = {
              transactionStatus: newTransactionStatus,
              decisionStatus: newDecisionStatus,
              actionStatus: reconciledActionStatus,
              ...(caseAttribution ? { caseAttribution } : {}),
              ...(isRecovered ? { reconciledActionId: targetAction?.id || null } : {}),
            };

            // 6a. Update Transaction Record. Only the approved keys (buildOutcomeMetadataPatch) are
            // written over the stored metadata; the event's details are never merged into it (P2-3).
            await tx
              .update(transactions)
              .set({
                status: newTransactionStatus,
                metadata: {
                  ...(baseTx.metadata || {}),
                  ...buildOutcomeMetadataPatch({
                    event,
                    existingMetadata: baseTx.metadata,
                    verifiedPaymentDetails,
                    recoveredAmount,
                    reconciledAt: new Date().toISOString(),
                  }),
                },
                updatedAt: new Date(),
              })
              .where(eq(transactions.id, event.transactionId));


          // 6b. Update Decision Record (only the credited case). A recovered outcome changes its status
          // only; its final action stays as persisted.
          if (creditCase) {
          await tx
            .update(decisions)
            .set(isRecovered
              ? { status: newDecisionStatus }
              : {
                status: newDecisionStatus,
                finalAction: event.toolName || currentDecision.finalAction || currentDecision.recommendedAction,
              })
            .where(eq(decisions.id, creditedCaseId));
          }

          // 6b-2. Once the payment is settled, any case still waiting for
          // review on the same transaction can never run (the review service
          // refuses terminal transactions). Close it, atomically with this
          // reconciliation, so it leaves the review queue instead of sitting
          // there stuck. Audited; nothing is deleted.
          if (TERMINAL_TRANSACTION_STATUSES.includes(newTransactionStatus)) {
            await supersedeStaleReviews(event.transactionId, {
              supersededBy: creditedCaseId,
              reason: `Payment already ${newTransactionStatus} through another case (outcome ${event.eventType}).`,
              executor: tx,
            });
          }

          // 6c. Reconcile the action (only for the credited case)
          if (!creditCase) {
            // Nothing: no action is marked successful for a case the payment was not attributed to.
          } else if (isRecovered) {
            // Link the payment to the action that already succeeded; its status is not changed. With no
            // such action nothing is created: a payment is not the result of any tool.
            if (targetAction) {
              await tx
                .update(actions)
                .set({
                  result: {
                    ...(targetAction.result || {}),
                    paymentReconciliation: {
                      outcome: event.outcome,
                      outcomeEventId: event.eventId,
                      razorpayOrderId: verifiedProvenance.razorpayOrderId,
                      razorpayPaymentId: verifiedProvenance.razorpayPaymentId,
                      reconciledAt: new Date().toISOString(),
                    },
                  },
                })
                .where(and(eq(actions.id, targetAction.id), inArray(actions.status, PAYMENT_LINKABLE_ACTION_STATUSES)));
            }
          } else if (targetAction) {
            if (!actionUpgradeRefused) {
              await tx
                .update(actions)
                .set({
                  status: actionStatus,
                  result: {
                    ...(targetAction.result || {}),
                    ...(event.details?.toolOutput || {}),
                    outcome: event.outcome,
                    outcomeEventId: event.eventId,
                    reconciledAt: new Date().toISOString(),
                  },
                })
                .where(eq(actions.id, targetAction.id));
            }
          } else if (event.toolName) {
            await tx
              .insert(actions)
              .values({
                decisionId: creditedCaseId,
                toolName: event.toolName,
                toolParams: event.details?.toolParams || {},
                status: actionStatus,
                result: {
                  ...(event.details?.toolOutput || {}),
                  outcome: event.outcome,
                  outcomeEventId: event.eventId,
                  reconciledAt: new Date().toISOString(),
                },
              });
          }

          // 6d. Append Immutable Audit Log in Messages Table
          const auditToolName = isRecovered ? persistedFinalAction : event.toolName;
          await tx
            .insert(messages)
            .values({
              transactionId: event.transactionId,
              eventTaken,
              channel: auditToolName === 'send_recovery_message' ? 'email' : 'system_reconciliation',
              details: {
                caseId: creditedCaseId,
                outcomeEventId: event.eventId,
                eventType: event.eventType,
                outcome: event.outcome,
                toolName: auditToolName,
                ...(isRecovered && (event.toolName ?? null) !== auditToolName ? { claimedToolName: event.toolName ?? null } : {}),
                recoveredAmount: isRecovered ? recoveredAmount : (event.recoveredAmount || 0),
                reconciledAt: new Date().toISOString(),
                // What the outcome asked for vs. what the lifecycle rules allowed (e.g. a late
                // failure on an already-recovered payment leaves it recovered).
                transactionStatusBefore: previousState.transactionStatus,
                transactionStatusAfter: newTransactionStatus,
                ...(requestedTransactionStatus !== newTransactionStatus || requestedDecisionStatus !== newDecisionStatus
                  ? { statusChangeRefused: { requestedTransactionStatus, requestedDecisionStatus, reason: 'settled_lifecycle_state' } }
                  : {}),
                ...(actionUpgradeRefused
                  ? { actionStatusChangeRefused: { actionId: targetAction.id, actionStatus: targetAction.status, requestedActionStatus: actionStatus } }
                  : {}),
                details: outcomeDetails,
                ...(verifiedProvenance ? {
                  paymentProvenance: { verified: true, ...verifiedProvenance },
                  caseAttribution,
                  reconciledActionId: targetAction?.id || null,
                } : {}),
                ...(creditCase ? {} : { claimedCaseId: event.caseId }),
              },
            });

          // Test seam: lets tests fail the transaction after every write, before COMMIT.
          if (hooks.beforeCommit) await hooks.beforeCommit();
        });
      },
      {
        maxRetries: retryConfig.maxRetries !== undefined ? retryConfig.maxRetries : (config.retry?.maxRetries || 3),
        initialDelayMs: retryConfig.initialDelayMs !== undefined ? retryConfig.initialDelayMs : (config.retry?.initialDelayMs || 100),
        maxDelayMs: retryConfig.maxDelayMs !== undefined ? retryConfig.maxDelayMs : (config.retry?.maxDelayMs || 2000),
        backoffMultiplier: retryConfig.backoffMultiplier !== undefined ? retryConfig.backoffMultiplier : (config.retry?.backoffMultiplier || 2),
        jitter: retryConfig.jitter !== false,
      }
    );
    });
    } catch (err) {
      if (err?.code !== PROVENANCE_ERROR_CODE) throw err;
      ledgerEventId = null; // recorded as dead-lettered by the handler, with the rejection reason
      return await rejectUnprovenRecoveredOutcome({ err, event, rawPayload, topic, partition, message, consumer, startTime });
    }

    if (duplicateInTransaction) {
      ledgerEventId = null;
      await setIdempotencyMarker(idempotencyKey, 86400);
      return skipDuplicate('duplicate_event_id', 'database_transaction', 'completed');
    }
    ledgerEventId = null;
    // Fast path for later duplicates; written only now that the ledger row is committed.
    await setIdempotencyMarker(idempotencyKey, 86400);

    // 7. Safe Manual Offset Commit (Only committed after successful atomic DB transaction)
    if (consumer) {
      await consumer.commitOffsets([
        { topic, partition, offset: (Number(message.offset) + 1).toString() },
      ]);
    }

    // 8. Structured Observability Log
    const durationMs = Date.now() - startTime;
    metrics.recordKafkaProcessed(topic, 'success', durationMs / 1000);
    consumerLogger.info('OUTCOME_RECONCILED', {
      event: 'OUTCOME_RECONCILED',
      eventId: event.eventId,
      caseId: event.caseId,
      transactionId: event.transactionId,
      topic,
      partition,
      offset: message.offset,
      previousState,
      newState,
      outcome: event.outcome,
      recoveredAmount: verifiedProvenance ? verifiedProvenance.amountMinor / 100 : (event.recoveredAmount || 0),
      processingResult: paymentAlreadyReconciled ? 'payment_already_reconciled' : 'reconciled_atomic',
      ...(paymentAlreadyReconciled ? { paymentAlreadyReconciled } : {}),
      durationMs,
    });

    return {
      success: true,
      eventId: event.eventId,
      caseId: event.caseId,
      transactionId: event.transactionId,
      previousState,
      newState,
      ...(paymentAlreadyReconciled ? { paymentAlreadyReconciled: true, priorReconciliation: paymentAlreadyReconciled } : {}),
      durationMs,
    };
  } catch (error) {
    // 9. Unhandled or exhausted error -> Route to DLQ & Commit Offset
    const failureType = classifyError(error);
    const retryCount = error.retryCount || 0;
    metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
    metrics.recordDlqRouted(topic, failureType);

    consumerLogger.error(`Routing event to DLQ due to ${failureType}`, {
      error: error.message,
      failureType,
      retryCount,
      topic,
      partition,
      offset: message.offset,
    });

    const dlqResult = await routeToDlq({
      topic,
      partition,
      offset: message.offset,
      error,
      failureType,
      retryCount,
      originalPayload: rawPayload || (message.value ? (Buffer.isBuffer(message.value) ? message.value.toString('utf-8') : String(message.value)) : null),
      originalEventId: eventId,
      transactionId,
      customerId: rawPayload?.customerId,
    });

    // The reconciliation rolled back and the event is in the DLQ: record that durably before the
    // offset commit, so only an operator replay (a new, audited event) re-applies it.
    if (ledgerEventId) {
      await markDeadLettered({
        consumer: CONSUMERS.OUTCOME_RECONCILER,
        eventId: ledgerEventId,
        transactionId,
        result: { dlqEventId: dlqResult.eventId, failureType, error: String(error.message || '').slice(0, 500) },
      }).catch((ledgerErr) => consumerLogger.error('Could not record dead-lettered outcome', { eventId: ledgerEventId, error: ledgerErr.message }));
    }

    if (consumer) {
      await consumer.commitOffsets([
        { topic, partition, offset: (Number(message.offset) + 1).toString() },
      ]);
    }

    return {
      success: false,
      routedToDlq: true,
      failureType,
      error: error.message,
      dlqEventId: dlqResult.eventId,
      retryCount,
    };
  }
  });
  });
}

/**
 * Start the Outcome Worker Consumer (outcome-worker-group)
 */
export async function startOutcomeConsumer(options = {}) {
  if (isRunning && !options.groupId) {
    console.log('[Outcome Consumer] Worker is already running.');
    return outcomeConsumerInstance;
  }

  const groupId = options.groupId || config.kafka.outcomeWorkerGroup;
  const topic = options.topic || config.kafka.recoveryOutcomesTopic;
  // Bootstrap position for a group with no committed offsets only (see config.kafka.initialOffset).
  const fromBeginning = options.fromBeginning !== undefined ? options.fromBeginning : config.kafka.initialOffset === 'earliest';

  const consumer = createConsumer({ groupId });

  await consumer.connect();
  await consumer.subscribe({
    topic,
    fromBeginning,
  });

  console.log(`[Outcome Consumer] ${groupId} subscribed to topic: ${topic} (initial offset for a new group: ${fromBeginning ? 'earliest' : 'latest'}; duplicates deduplicated by processed_events)`);

  if (!options.groupId) {
    outcomeConsumerInstance = consumer;
    isRunning = true;
  }

  consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message }) => {
      try {
        await processOutcomeMessage({
          topic,
          partition,
          message,
          consumer,
          consumerGroup: groupId,
          retryConfig: options.retryConfig || {},
        });
      } catch (err) {
        console.error(`[Outcome Consumer Fatal] Message at ${topic}[${partition}] offset ${message.offset} failed unexpectedly:`, err);
      }
    },
  });

  return consumer;
}

/**
 * Stop the Outcome Worker Consumer cleanly
 */
export async function stopOutcomeConsumer() {
  if (outcomeConsumerInstance) {
    try {
      await outcomeConsumerInstance.stop();
      await outcomeConsumerInstance.disconnect();
      outcomeConsumerInstance = null;
      isRunning = false;
      console.log('[Outcome Consumer] Worker disconnected cleanly.');
    } catch (err) {
      console.error('[Outcome Consumer] Error during disconnect:', err.message);
    }
  }
}
