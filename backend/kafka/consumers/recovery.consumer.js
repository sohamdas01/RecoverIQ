import crypto from 'crypto';
import { createConsumer } from '../kafka.client.js';
import { config } from '../../services/config/index.js';
import {
  EVENT_TYPES,
  OUTCOME_TYPES,
  deserializeEvent,
  validatePaymentEvent,
} from '../schemas/events.schema.js';
import { getTransactionById } from '../../db/queries/transactions.queries.js';
import { PipelineEventAlreadyHasCaseError } from '../../services/recovery/recovery.orchestrator.js';
import { hasIdempotencyMarker, setIdempotencyMarker } from '../../redis/redis.client.js';
import {
  CONSUMERS,
  claimEvent,
  findPriorPipelineRun,
  markDeadLettered,
  releaseClaim,
} from '../../db/queries/processed-events.queries.js';
import { RESOLUTIONS, recordLeaseRecoveryAudit, runPipelineEvent } from './recovery-pipeline.runner.js';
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

const consumerLogger = logger.withComponent('recovery_consumer');

let recoveryConsumerInstance = null;
let isRunning = false;

function getHeaderStr(headers, key) {
  if (!headers || headers[key] === undefined || headers[key] === null) return undefined;
  const val = headers[key];
  return Buffer.isBuffer(val) ? val.toString('utf-8') : String(val);
}

/**
 * Process a single payment failure event from payment-events topic
 */
/**
 * @param {Object} [params.hooks] / [params.deps] / [params.orchestratorOptions] test seams passed to the
 *   pipeline runner (crash simulation, fake publisher, fixed agent proposals).
 */
export async function processPaymentMessage({
  topic, partition, message, consumer, retryConfig = {}, consumerGroup = null,
  hooks = null, deps = null, orchestratorOptions = null,
}) {
  const startTime = Date.now();
  let rawPayload = null;
  let claimedEventId = null; // set once this worker holds the durable claim on the event
  let claimAttempt = null; // claim number held (fences releaseClaim)
  let runCtx = null;
  const headerRequestId = sanitizeCorrelationId(getHeaderStr(message.headers, 'requestId') || getHeaderStr(message.headers, 'x-request-id'));
  const headerCorrelationId = sanitizeCorrelationId(getHeaderStr(message.headers, 'correlationId') || getHeaderStr(message.headers, 'x-correlation-id')) || headerRequestId;
  const headerOriginalEventId = getHeaderStr(message.headers, 'originalEventId');
  const headerReplayEventId = getHeaderStr(message.headers, 'replayEventId');
  let eventId = getHeaderStr(message.headers, 'eventId');
  let transactionId = getHeaderStr(message.headers, 'transactionId');
  let customerId = getHeaderStr(message.headers, 'customerId');

  const initialContext = {
    requestId: headerRequestId,
    correlationId: headerCorrelationId,
    originalEventId: headerOriginalEventId,
    replayEventId: headerReplayEventId,
    eventId,
    transactionId,
    customerId,
  };

  metrics.recordKafkaConsumed(topic, 'recovery-worker-group');

  // Extract W3C trace context from Kafka headers
  const parentTraceContext = extractTraceContext(message.headers, kafkaHeaderGetter);

  return withSpan(`kafka.consume ${topic}`, {
    kind: SpanKind.CONSUMER,
    parentContext: parentTraceContext,
    attributes: {
      'messaging.system': 'kafka',
      'messaging.source': topic,
      'messaging.kafka.partition': partition,
      'messaging.kafka.consumer_group': 'recovery-worker-group',
      'component': 'recovery_consumer',
    },
  }, async (consumerSpan) => {
    return runWithCorrelationContext(initialContext, async () => {

    try {
      // 1. Deserialize message (Poison message check)
      const deserialized = deserializeEvent(message.value);
      if (!deserialized.success) {
        metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
        metrics.recordDlqRouted(topic, 'poison_message');
        consumerLogger.error('Deserialization error on payment event', {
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
        customerId,
      });

      if (consumer) {
        await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
      }
      return { success: false, routedToDlq: true, failureType: 'poison_message', error: deserialized.error, dlqEventId: dlqResult.eventId };
    }

    rawPayload = deserialized.data;
    eventId = rawPayload?.eventId || eventId;
    transactionId = rawPayload?.transactionId || transactionId;
    customerId = rawPayload?.customerId || customerId;

    updateCorrelationContext({
      eventId,
      transactionId,
      customerId,
      originalEventId: rawPayload?.originalEventId || headerOriginalEventId,
      replayEventId: rawPayload?.replayEventId || headerReplayEventId,
    });

    // 2. Validate against Zod PaymentEventSchema contract
    const validation = validatePaymentEvent(rawPayload);
    if (!validation.success) {
      metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
      metrics.recordDlqRouted(topic, 'schema_validation_error');
      consumerLogger.error('Payment event contract validation rejected', {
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
        customerId,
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

    // 3. Event-Level Idempotency. PostgreSQL (processed_events) is the source of truth; the Redis
    //    marker is only a fast path written after durable completion, so an expired key can never
    //    cause a second run. The claim is exclusive: concurrent deliveries cannot both win it.
    //    A delivery may take over an EXPIRED claim (crashed worker) only after the backoff and while
    //    attempts remain; the takeover resumes the earlier run instead of repeating it (runner).
    const idempotencyKey = `idempotency:recovery_processed:${event.eventId}`;
    const commit = async () => {
      if (consumer) {
        await consumer.commitOffsets([{ topic, partition, offset: (Number(message.offset) + 1).toString() }]);
      }
    };
    const skip = async (reason, source, row = null) => {
      consumerLogger.warn('Duplicate event detected, skipping redundant recovery execution', {
        eventId: event.eventId,
        transactionId: event.transactionId,
        reason,
        source,
        ledgerStatus: row?.status,
      });
      await commit();
      return {
        success: true,
        skipped: true,
        reason,
        source,
        ledgerStatus: row?.status,
        eventId: event.eventId,
        transactionId: event.transactionId,
      };
    };
    if (await hasIdempotencyMarker(idempotencyKey)) return skip('duplicate_event_id', 'redis');

    const leaseRecovery = config.kafka.leaseRecovery;
    const claim = await claimEvent({
      consumer: CONSUMERS.RECOVERY_PIPELINE,
      eventId: event.eventId,
      topic,
      partition,
      offset: message.offset,
      consumerGroup,
      transactionId: event.transactionId,
      // Replay lineage comes from the raw payload (the payment schema strips unknown keys).
      originalEventId: rawPayload?.isReplay ? (rawPayload.originalEventId || null) : null,
      replayedFromDlqId: rawPayload?.isReplay ? (rawPayload.replayedFromDlqId || null) : null,
      leaseSeconds: config.kafka.claimLeaseSeconds,
      payload: event, // lets the lease sweeper resume or dead-letter the event if this worker dies
      claimedBy: consumerGroup ? `consumer:${consumerGroup}` : 'consumer',
      reclaimBackoffSeconds: leaseRecovery.backoffBaseSeconds,
      reclaimBackoffMaxSeconds: leaseRecovery.backoffMaxSeconds,
      maxAttempts: config.kafka.maxEventAttempts,
    });
    if (!claim.claimed) {
      const status = claim.row?.status;
      if (status === 'completed') await setIdempotencyMarker(idempotencyKey, 86400);
      const reason = status === 'completed' ? 'duplicate_event_id'
        : status === 'dead_lettered' ? 'dead_lettered'
        : status === 'reconciliation_required' ? 'reconciliation_required'
        : 'in_progress';
      return skip(reason, 'database', claim.row);
    }
    claimedEventId = event.eventId;
    claimAttempt = claim.row.attempts;
    if (claim.reclaimed) {
      metrics.recordLeaseExpired(CONSUMERS.RECOVERY_PIPELINE, 'redelivery');
      consumerLogger.warn('Reclaimed an expired processing claim (previous worker did not finish); resuming safely', {
        eventId: event.eventId,
        attempts: claim.row.attempts,
      });
    }

    // 4. Bounded Recheck for Authoritative State in PostgreSQL
    const entityRecheckRetries = retryConfig.entityRecheckRetries !== undefined ? retryConfig.entityRecheckRetries : (config.retry?.entityRecheckRetries || 3);
    const entityRecheckDelayMs = retryConfig.entityRecheckDelayMs !== undefined ? retryConfig.entityRecheckDelayMs : (config.retry?.entityRecheckDelayMs || 100);

    let txData = null;
    try {
      txData = await executeWithRetry(
        async (attempt) => {
          const data = await getTransactionById(event.transactionId);
          if (!data) {
            const notFoundErr = new Error(`Transaction ${event.transactionId} not found in PostgreSQL`);
            notFoundErr.code = 'TRANSACTION_NOT_FOUND';
            notFoundErr.isEntityMissing = true;
            throw notFoundErr;
          }
          return data;
        },
        {
          maxRetries: entityRecheckRetries,
          initialDelayMs: entityRecheckDelayMs,
          backoffMultiplier: 1.5,
          jitter: false,
          shouldRetry: (err) => err.isEntityMissing === true || isTransientError(err),
        }
      );
    } catch (err) {
      if (err.isEntityMissing) {
        consumerLogger.error(`Transaction ${event.transactionId} not found after ${entityRecheckRetries} bounded checks. Routing to DLQ.`, {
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
        // Durable record before the offset commit: only an operator DLQ replay re-runs it.
        await markDeadLettered({
          consumer: CONSUMERS.RECOVERY_PIPELINE,
          eventId: event.eventId,
          result: { dlqEventId: dlqResult.eventId, failureType: 'database_error' },
        });
        claimedEventId = null;

        await commit();

        return {
          success: false,
          routedToDlq: true,
          failureType: 'database_error',
          error: `Transaction ${event.transactionId} not found after bounded rechecks`,
          dlqEventId: dlqResult.eventId,
        };
      }
      throw err;
    }

    const { transaction, customer } = txData;

    // 5. Run (or, after a crashed earlier claim, resume) the pipeline with transient-error retries.
    //    Each retry re-reads what is already durable (case, checkpointed outcome), so a retry can
    //    never create a second case or repeat a payment attempt; publishing uses a stable eventId.
    runCtx = {
      event,
      freshClaim: !claim.reclaimed,
      transaction,
      customer,
      source: claim.reclaimed ? 'redelivery' : 'consumer',
      hooks,
      deps,
      orchestratorOptions,
    };
    const run = await executeWithRetry(
      async () => {
        try {
          return await runPipelineEvent(runCtx);
        } finally {
          runCtx.freshClaim = false; // a retry must look for what the failed try left behind
        }
      },
      {
        maxRetries: retryConfig.maxRetries !== undefined ? retryConfig.maxRetries : (config.retry?.maxRetries || 3),
        initialDelayMs: retryConfig.initialDelayMs !== undefined ? retryConfig.initialDelayMs : (config.retry?.initialDelayMs || 100),
        maxDelayMs: retryConfig.maxDelayMs !== undefined ? retryConfig.maxDelayMs : (config.retry?.maxDelayMs || 2000),
        backoffMultiplier: retryConfig.backoffMultiplier !== undefined ? retryConfig.backoffMultiplier : (config.retry?.backoffMultiplier || 2),
        jitter: retryConfig.jitter !== false,
        shouldRetry: (err) => !(err instanceof PipelineEventAlreadyHasCaseError) && isTransientError(err),
      }
    );
    claimedEventId = null;

    // 6. The runner recorded completion durably FIRST; then the fast-path marker, then the offset.
    if (run.completed) await setIdempotencyMarker(idempotencyKey, 86400);
    await commit();
    if (claim.reclaimed) {
      metrics.recordLeaseRecovery(CONSUMERS.RECOVERY_PIPELINE, 'redelivery', run.resolution);
      await recordLeaseRecoveryAudit({ event, source: 'redelivery', attempt: claimAttempt, run });
    }

    if (run.resolution !== RESOLUTIONS.PROCESSED) {
      const durationMs = Date.now() - startTime;
      metrics.recordKafkaProcessed(topic, run.resolution === RESOLUTIONS.RECONCILIATION_REQUIRED ? 'failed' : 'success', durationMs / 1000);
      consumerLogger.info('RECOVERY_RESUMED', {
        event: 'RECOVERY_RESUMED',
        eventId: event.eventId,
        transactionId: event.transactionId,
        resolution: run.resolution,
        caseId: run.decisionId || null,
        durationMs,
      });
      const ownedElsewhere = run.resolution === RESOLUTIONS.CONCURRENT_OWNER || run.resolution === RESOLUTIONS.NOT_OWNED;
      return {
        success: run.resolution !== RESOLUTIONS.RECONCILIATION_REQUIRED,
        resumed: !ownedElsewhere,
        skipped: ownedElsewhere,
        ...(ownedElsewhere ? { reason: 'in_progress' } : {}),
        resolution: run.resolution,
        reconciliationRequired: run.resolution === RESOLUTIONS.RECONCILIATION_REQUIRED,
        eventId: event.eventId,
        transactionId: event.transactionId,
        decisionId: run.decisionId || null,
        outcomeEventId: run.outcomePayload?.eventId || null,
        outcome: run.outcomePayload?.outcome || null,
        durationMs,
      };
    }

    const pipelineResult = run.orchestration;

    // 7. Structured Observability Log
    const durationMs = Date.now() - startTime;
    updateCorrelationContext({ caseId: pipelineResult.decision.id });

    metrics.recordKafkaProcessed(topic, 'success', durationMs / 1000);

    consumerLogger.info('RECOVERY_PROCESSED', {
      event: 'RECOVERY_PROCESSED',
      eventId: event.eventId,
      transactionId: transaction.id,
      customerId: customer.id,
      caseId: pipelineResult.decision.id,
      topic,
      partition,
      offset: message.offset,
      guardrailDecision: pipelineResult.policyResult.decision,
      decision: pipelineResult.policyResult.decision,
      outcome: pipelineResult.outcomeStatus,
      outcomeEventId: pipelineResult.outcomePayload.eventId,
      durationMs,
    });

    return {
      success: true,
      eventId: event.eventId,
      transactionId: transaction.id,
      decisionId: pipelineResult.decision.id,
      guardrailDecision: pipelineResult.policyResult.decision,
      outcome: pipelineResult.outcomeStatus,
      outcomeEventId: pipelineResult.outcomePayload.eventId,
      decision: pipelineResult.decision,
      executionResult: pipelineResult.executionResult,
      durationMs,
    };
  } catch (error) {
    const failureType = classifyError(error);
    const retryCount = error.retryCount || 0;

    // 8a. The run failed AFTER its case was created: dead-lettering would let a replay run the
    //     pipeline (and a payment attempt) again. Release the claim instead; the lease sweeper (or a
    //     later redelivery) resumes from the case with backoff, bounded by KAFKA_EVENT_MAX_ATTEMPTS.
    if (claimedEventId) {
      let caseExists = runCtx ? runCtx.stage !== 'claimed' : false;
      if (!caseExists && runCtx) {
        caseExists = await findPriorPipelineRun(claimedEventId, null).then(Boolean).catch(() => true);
      }
      if (caseExists) {
        const released = await releaseClaim({
          consumer: CONSUMERS.RECOVERY_PIPELINE,
          eventId: claimedEventId,
          attempt: claimAttempt,
          error: String(error.message || error).slice(0, 500),
        }).catch((ledgerErr) => {
          consumerLogger.error('Could not release claim after a failure', { eventId: claimedEventId, error: ledgerErr.message });
          return false;
        });
        metrics.recordKafkaProcessed(topic, 'failed', (Date.now() - startTime) / 1000);
        consumerLogger.error('Recovery run failed after its case was created; handed to lease recovery (no DLQ, no re-run)', {
          error: error.message,
          failureType,
          stage: runCtx?.stage,
          released,
        });
        await commit().catch(() => {});
        return {
          success: false,
          deferredToLeaseRecovery: true,
          failureType,
          error: error.message,
          retryCount,
        };
      }
    }

    // 8b. Unhandled or exhausted error before anything durable happened -> Route to DLQ & Commit Offset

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
      customerId,
    });

    // The event is now in the DLQ: record it durably (before the offset commit) so a redelivery or
    // an offset reset never re-runs it implicitly; an operator replay is the only way back.
    if (claimedEventId) {
      await markDeadLettered({
        consumer: CONSUMERS.RECOVERY_PIPELINE,
        eventId: claimedEventId,
        result: { dlqEventId: dlqResult.eventId, failureType, error: String(error.message || '').slice(0, 500) },
      }).catch((ledgerErr) => consumerLogger.error('Could not record dead-lettered event', { eventId: claimedEventId, error: ledgerErr.message }));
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
 * Start the Recovery Worker Consumer (recovery-worker-group)
 */
export async function startRecoveryConsumer(options = {}) {
  if (isRunning && !options.groupId) {
    console.log('[Recovery Consumer] Worker is already running.');
    return recoveryConsumerInstance;
  }

  const groupId = options.groupId || config.kafka.recoveryWorkerGroup;
  const topic = options.topic || config.kafka.paymentEventsTopic;
  // Bootstrap position for a group with no committed offsets (explicit and configurable; a group that
  // has committed offsets always resumes from them, so nothing unprocessed is skipped).
  const fromBeginning = options.fromBeginning !== undefined ? options.fromBeginning : config.kafka.initialOffset === 'earliest';

  const consumer = createConsumer({ groupId });

  await consumer.connect();
  await consumer.subscribe({
    topic,
    fromBeginning,
  });

  console.log(`[Recovery Consumer] ${groupId} subscribed to topic: ${topic} (initial offset for a new group: ${fromBeginning ? 'earliest' : 'latest'}; duplicates deduplicated by processed_events)`);

  if (!options.groupId) {
    recoveryConsumerInstance = consumer;
    isRunning = true;
  }

  consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message }) => {
      try {
        await processPaymentMessage({
          topic,
          partition,
          message,
          consumer,
          consumerGroup: groupId,
          retryConfig: options.retryConfig || {},
        });
      } catch (err) {
        console.error(`[Recovery Consumer Fatal] Message at ${topic}[${partition}] offset ${message.offset} failed unexpectedly:`, err);
      }
    },
  });

  return consumer;
}

/**
 * Stop the Recovery Worker Consumer cleanly
 */
export async function stopRecoveryConsumer() {
  if (recoveryConsumerInstance) {
    try {
      await recoveryConsumerInstance.stop();
      await recoveryConsumerInstance.disconnect();
      recoveryConsumerInstance = null;
      isRunning = false;
      console.log('[Recovery Consumer] Worker disconnected cleanly.');
    } catch (err) {
      console.error('[Recovery Consumer] Error during disconnect:', err.message);
    }
  }
}
