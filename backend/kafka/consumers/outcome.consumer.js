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
import { eq } from 'drizzle-orm';
import { supersedeStaleReviews, TERMINAL_TRANSACTION_STATUSES } from '../../db/queries/decisions.queries.js';
import { hasIdempotencyMarker, setIdempotencyMarker } from '../../redis/redis.client.js';
import { CONSUMERS, getProcessedEvent, markDeadLettered, recordCompletedInTransaction } from '../../db/queries/processed-events.queries.js';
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
  loadVerifiedWebhookDeliveries,
  lockClaimedOrder,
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
 * A 'recovered' outcome with no verified Razorpay payment behind it (see payment-provenance.js).
 * Its reconciliation transaction has rolled back, so the payment, case, action and revenue are exactly
 * as they were. Following the consumer's DLQ conventions:
 *  1. route it to the DLQ (failureType 'payment_provenance_rejected'). If that fails the error
 *     propagates and the offset is NOT committed, so Kafka redelivers and nothing is lost;
 *  2. mark it dead-lettered in the processed_events ledger: a redelivery of the same eventId is
 *     skipped, so it can never loop. Only an operator DLQ replay (a new, audited eventId) re-runs it,
 *     and that replay passes through this same check;
 *  3. append an audit record with the reason and the checks that failed;
 *  4. commit the offset.
 */
async function rejectUnprovenRecoveredOutcome({ err, event, rawPayload, topic, partition, message, consumer, startTime }) {
  const rejection = {
    reason: err.message,
    failedChecks: err.failedChecks,
    claimed: { ...err.claimed, recoveredAmount: event.recoveredAmount ?? null, currency: event.currency || null },
  };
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
    if (known && (known.status === 'completed' || known.status === 'dead_lettered')) {
      ledgerEventId = null;
      if (known.status === 'completed') await setIdempotencyMarker(idempotencyKey, 86400);
      return skipDuplicate(known.status === 'completed' ? 'duplicate_event_id' : 'dead_lettered', 'database', known.status);
    }

    // 4. Bounded Recheck for Authoritative State in PostgreSQL (Correction 1: Account for potential race condition)
    const entityRecheckRetries = retryConfig.entityRecheckRetries !== undefined ? retryConfig.entityRecheckRetries : (config.retry?.entityRecheckRetries || 3);
    const entityRecheckDelayMs = retryConfig.entityRecheckDelayMs !== undefined ? retryConfig.entityRecheckDelayMs : (config.retry?.entityRecheckDelayMs || 100);

    let currentTx = null;
    let currentDecision = null;
    let currentAction = null;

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

          const existingActions = await db.select().from(actions).where(eq(actions.decisionId, event.caseId)).limit(1);
          return { tx, dec, act: existingActions[0] || null };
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
      currentAction = state.act;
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
      actionStatus: currentAction?.status || 'none',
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
            }, tx);
            if (!firstApplication) {
              duplicateInTransaction = true;
              return;
            }
            duplicateInTransaction = false;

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
              });
              if (!evaluation.verified) throw new PaymentProvenanceError(evaluation, claimedPaymentReference(event));
              verifiedProvenance = evaluation.provenance;
            }
            const baseTx = lockedTx || currentTx;
            const baseDecision = lockedDecision || currentDecision;
            const settled = settleOutcomeStatuses({
              currentTransactionStatus: baseTx.status,
              currentDecisionStatus: baseDecision.status,
              requestedTransactionStatus,
              requestedDecisionStatus,
              isPendingReview,
            });
            newTransactionStatus = settled.transactionStatus;
            newDecisionStatus = settled.decisionStatus;
            previousState.transactionStatus = baseTx.status;
            previousState.decisionStatus = baseDecision.status;
            newState = { transactionStatus: newTransactionStatus, decisionStatus: newDecisionStatus, actionStatus };

            // 6a. Update Transaction Record
            await tx
              .update(transactions)
              .set({
                status: newTransactionStatus,
                metadata: {
                  ...(baseTx.metadata || {}),
                  ...(event.details || {}),
                  recoveredAmount: isRecovered ? (event.recoveredAmount || parseFloat(baseTx.amount)) : (baseTx.metadata?.recoveredAmount || 0),
                  lastOutcomeEventId: event.eventId,
                  lastOutcomeType: event.eventType,
                  lastReconciledAt: new Date().toISOString(),
                },
                updatedAt: new Date(),
              })
              .where(eq(transactions.id, event.transactionId));


          // 6b. Update Decision Record
          await tx
            .update(decisions)
            .set({
              status: newDecisionStatus,
              finalAction: event.toolName || currentDecision.finalAction || currentDecision.recommendedAction,
            })
            .where(eq(decisions.id, event.caseId));

          // 6b-2. Once the payment is settled, any case still waiting for
          // review on the same transaction can never run (the review service
          // refuses terminal transactions). Close it, atomically with this
          // reconciliation, so it leaves the review queue instead of sitting
          // there stuck. Audited; nothing is deleted.
          if (TERMINAL_TRANSACTION_STATUSES.includes(newTransactionStatus)) {
            await supersedeStaleReviews(event.transactionId, {
              supersededBy: event.caseId,
              reason: `Payment already ${newTransactionStatus} through another case (outcome ${event.eventType}).`,
              executor: tx,
            });
          }

          // 6c. Reconcile / Insert Action Record
          if (currentAction) {
            await tx
              .update(actions)
              .set({
                status: actionStatus,
                result: {
                  ...(currentAction.result || {}),
                  ...(event.details?.toolOutput || {}),
                  outcome: event.outcome,
                  outcomeEventId: event.eventId,
                  reconciledAt: new Date().toISOString(),
                },
              })
              .where(eq(actions.id, currentAction.id));
          } else if (event.toolName) {
            await tx
              .insert(actions)
              .values({
                decisionId: event.caseId,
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
          await tx
            .insert(messages)
            .values({
              transactionId: event.transactionId,
              eventTaken,
              channel: event.toolName === 'send_recovery_message' ? 'email' : 'system_reconciliation',
              details: {
                caseId: event.caseId,
                outcomeEventId: event.eventId,
                eventType: event.eventType,
                outcome: event.outcome,
                toolName: event.toolName,
                recoveredAmount: event.recoveredAmount || 0,
                reconciledAt: new Date().toISOString(),
                // What the outcome asked for vs. what the lifecycle rules allowed (e.g. a late
                // failure on an already-recovered payment leaves it recovered).
                transactionStatusBefore: previousState.transactionStatus,
                transactionStatusAfter: newTransactionStatus,
                ...(requestedTransactionStatus !== newTransactionStatus || requestedDecisionStatus !== newDecisionStatus
                  ? { statusChangeRefused: { requestedTransactionStatus, requestedDecisionStatus, reason: 'settled_lifecycle_state' } }
                  : {}),
                details: event.details || {},
                ...(verifiedProvenance ? { paymentProvenance: { verified: true, ...verifiedProvenance } } : {}),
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
      recoveredAmount: event.recoveredAmount || 0,
      processingResult: 'reconciled_atomic',
      durationMs,
    });

    return {
      success: true,
      eventId: event.eventId,
      caseId: event.caseId,
      transactionId: event.transactionId,
      previousState,
      newState,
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
