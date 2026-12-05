/**
 * Durable Kafka event idempotency (table processed_events, migration 0005).
 *
 * PostgreSQL is the source of truth for "has this consumer already applied this event?". The
 * PRIMARY KEY (consumer, event_id) makes a second application impossible even when Redis keys have
 * expired, the consumer group is new, or Kafka offsets were reset. Redis is only a fast-path cache
 * written AFTER the database has recorded completion.
 *
 * Rules (docs/kafka-idempotency.md):
 *  - `consumer` is the logical handler, never the Kafka group id.
 *  - A 'completed' or 'dead_lettered' event is never processed again by the same consumer.
 *  - A 'processing' claim is exclusive until its lease expires; only then may a redelivery reclaim it
 *    (crash recovery). Concurrent deliveries of the same event cannot both win the claim.
 *  - An operator DLQ replay is a NEW event (new eventId) that records original_event_id and
 *    replayed_from_dlq_id; the replay itself is recorded once per DLQ record under 'dlq_replay'.
 *  - Expired leases (migration 0006): a stranded 'processing' event is re-claimed only after its lease
 *    has expired AND an exponential backoff (base * 2^(attempts-1), capped) has passed, measured on the
 *    database clock, and never once `attempts` has reached the configured maximum (the lease sweeper
 *    then exhausts it). 'reconciliation_required' is terminal for automation: only a human resolves it.
 */
import { sql } from 'drizzle-orm';
import { pool, db } from '../index.js';
import { processedEvents } from '../../../drizzle/schema.js';

export const CONSUMERS = Object.freeze({
  RECOVERY_PIPELINE: 'recovery_pipeline',
  OUTCOME_RECONCILER: 'outcome_reconciler',
  DLQ_REPLAY: 'dlq_replay',
});

const run = (executor, text, params) => (executor || pool).query(text, params);
const json = (value) => (value == null ? null : JSON.stringify(value));

/**
 * SQL for "this row's lease expired and its backoff has passed" (database clock). The two params are
 * the backoff base / cap in seconds; attempts is the number of claims so far (1 after the first delivery).
 */
const reclaimDue = (alias, baseParam, capParam) => `(${alias}.lease_expires_at
      + make_interval(secs => LEAST(${capParam}::double precision,
                                    ${baseParam}::double precision * power(2, GREATEST(${alias}.attempts - 1, 0))))) <= now()`;

/**
 * Claims an event for exclusive processing. Atomic under concurrency (INSERT ... ON CONFLICT).
 *
 * @returns {Promise<{ claimed: true, row: object, reclaimed: boolean } | { claimed: false, row: object }>}
 *   claimed=false carries the existing row: status 'completed' / 'dead_lettered' (already handled)
 *   or 'processing' with a live lease (another worker holds it).
 */
export async function claimEvent({
  consumer, eventId, topic = null, partition = null, offset = null, consumerGroup = null,
  transactionId = null, merchantId = null, originalEventId = null, replayedFromDlqId = null,
  leaseSeconds = 300, force = false, payload = null, claimedBy = null,
  // Re-claiming an expired lease: wait base * 2^(attempts-1) seconds (capped) after expiry, and stop
  // once `maxAttempts` claims were made (null = unbounded, e.g. operator replays).
  reclaimBackoffSeconds = 0, reclaimBackoffMaxSeconds = 3600, maxAttempts = null,
}, executor) {
  const { rows } = await run(executor, `
    INSERT INTO processed_events AS pe
           (consumer, event_id, status, topic, partition, kafka_offset, consumer_group, transaction_id, merchant_id,
            original_event_id, replayed_from_dlq_id, lease_expires_at, payload, claimed_by)
    VALUES ($1, $2, 'processing', $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11::double precision), $13::jsonb, $14)
    ON CONFLICT (consumer, event_id) DO UPDATE
       SET status = 'processing',
           attempts = pe.attempts + 1,
           lease_expires_at = EXCLUDED.lease_expires_at,
           topic = COALESCE(EXCLUDED.topic, pe.topic),
           partition = COALESCE(EXCLUDED.partition, pe.partition),
           kafka_offset = COALESCE(EXCLUDED.kafka_offset, pe.kafka_offset),
           consumer_group = COALESCE(EXCLUDED.consumer_group, pe.consumer_group),
           payload = COALESCE(pe.payload, EXCLUDED.payload),
           claimed_by = EXCLUDED.claimed_by,
           updated_at = now()
     WHERE (pe.status = 'processing'
            AND pe.lease_expires_at < now()
            AND ${reclaimDue('pe', '$15', '$16')}
            AND ($17::int IS NULL OR pe.attempts < $17::int))
        OR pe.status = 'failed'
        OR $12::boolean
    RETURNING pe.*, (xmax = 0) AS inserted`,
  [consumer, eventId, topic, partition, offset == null ? null : String(offset), consumerGroup, transactionId, merchantId,
    originalEventId, replayedFromDlqId, leaseSeconds, force, json(payload), claimedBy,
    reclaimBackoffSeconds, reclaimBackoffMaxSeconds, maxAttempts]);
  if (rows[0]) return { claimed: true, row: rows[0], reclaimed: !rows[0].inserted };
  const existing = await getProcessedEvent(consumer, eventId, executor);
  return { claimed: false, row: existing };
}

/**
 * Records an event as completed in ONE statement, for handlers whose business writes run in the same
 * database transaction (pass that drizzle transaction). Returns false when the event was already
 * recorded by this consumer: the caller must then skip its writes (the transaction is a no-op).
 * A concurrent duplicate blocks on the primary key until the first transaction ends.
 */
export async function recordCompletedInTransaction({
  consumer, eventId, topic = null, partition = null, offset = null, consumerGroup = null,
  transactionId = null, merchantId = null, originalEventId = null, replayedFromDlqId = null, result = null,
}, drizzleTx = db) {
  const rows = await drizzleTx
    .insert(processedEvents)
    .values({
      consumer, eventId, status: 'completed', topic, partition, kafkaOffset: offset == null ? null : String(offset), consumerGroup,
      transactionId, merchantId, originalEventId, replayedFromDlqId, result, completedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ eventId: processedEvents.eventId });
  return rows.length === 1;
}

/**
 * Claims, inside the caller's reconciliation transaction, an event whose earlier delivery was
 * rejected only for missing payment provenance (status 'dead_lettered', failureType
 * 'payment_provenance_rejected'). Such a rejection is not final: the same eventId may arrive again
 * once a verified payment exists (e.g. a forged outcome that used a genuine payment's deterministic
 * eventId first). The row moves to 'completed' only if the caller's transaction commits, i.e. only if
 * the provenance check passes this time; otherwise the rollback restores the rejection. Any other
 * dead-lettered or completed row is never touched. Returns true when this call claimed it.
 */
export async function claimProvenanceRejectedInTransaction({ consumer, eventId, failureType, result = null }, drizzleTx) {
  const res = await drizzleTx.execute(sql`
    UPDATE processed_events
       SET status = 'completed', completed_at = now(), updated_at = now(), lease_expires_at = NULL,
           result = COALESCE(${json(result)}::jsonb, '{}'::jsonb)
                    || jsonb_build_object('supersededProvenanceRejection', result -> 'rejection')
     WHERE consumer = ${consumer} AND event_id = ${eventId}
       AND status = 'dead_lettered' AND result ->> 'failureType' = ${failureType}
    RETURNING event_id`);
  return (res?.rows || res || []).length === 1;
}

/**
 * Marks a claimed event completed (before the Kafka offset is committed). Only a 'processing' row
 * moves: a row another runner already completed, dead-lettered or sent to reconciliation is never
 * overwritten. Returns true when this call completed it.
 */
export async function completeEvent({ consumer, eventId, result = null, transactionId = null, merchantId = null }, executor) {
  const { rowCount } = await run(executor, `
    UPDATE processed_events
       SET status = 'completed', completed_at = now(), lease_expires_at = NULL, claimed_by = NULL, updated_at = now(),
           result = COALESCE(result, '{}'::jsonb) || COALESCE($3::jsonb, '{}'::jsonb),
           transaction_id = COALESCE($4, transaction_id), merchant_id = COALESCE($5, merchant_id)
     WHERE consumer = $1 AND event_id = $2 AND status = 'processing'`,
  [consumer, eventId, json(result), transactionId, merchantId]);
  return rowCount === 1;
}

/**
 * Durable progress note on a claimed event, e.g. the outcome payload BEFORE it is published, so a
 * runner that resumes after a crash republishes exactly that payload (same eventId) instead of
 * re-running the pipeline.
 */
export async function checkpointEvent({ consumer, eventId, result, transactionId = null, merchantId = null }, executor) {
  const { rowCount } = await run(executor, `
    UPDATE processed_events
       SET result = COALESCE(result, '{}'::jsonb) || $3::jsonb, updated_at = now(),
           transaction_id = COALESCE($4, transaction_id), merchant_id = COALESCE($5, merchant_id)
     WHERE consumer = $1 AND event_id = $2 AND status = 'processing'`,
  [consumer, eventId, json(result || {}), transactionId, merchantId]);
  return rowCount === 1;
}

/**
 * Gives up this runner's lease after a failure so the backoff starts now (instead of waiting for the
 * lease to run out). Fenced: only the holder of claim number `attempt` can release it.
 */
export async function releaseClaim({ consumer, eventId, attempt, error = null }, executor) {
  const { rowCount } = await run(executor, `
    UPDATE processed_events
       SET lease_expires_at = now(), last_error = $4, claimed_by = NULL, updated_at = now()
     WHERE consumer = $1 AND event_id = $2 AND status = 'processing' AND attempts = $3`,
  [consumer, eventId, attempt, error == null ? null : String(error).slice(0, 1000)]);
  return rowCount === 1;
}

/**
 * Parks an event whose crashed run left an external action with an unknown result. Automation never
 * touches it again (no retry, no DLQ replay without force); a human reconciles it.
 */
export async function markReconciliationRequired({ consumer, eventId, result = null, error = null }, executor) {
  const { rowCount } = await run(executor, `
    UPDATE processed_events
       SET status = 'reconciliation_required', lease_expires_at = NULL, claimed_by = NULL, updated_at = now(),
           last_error = COALESCE($4, last_error),
           result = COALESCE(result, '{}'::jsonb) || COALESCE($3::jsonb, '{}'::jsonb)
     WHERE consumer = $1 AND event_id = $2 AND status = 'processing'`,
  [consumer, eventId, json(result), error == null ? null : String(error).slice(0, 1000)]);
  return rowCount === 1;
}

/**
 * Lease sweeper: atomically claims up to `limit` stranded events (lease expired, backoff passed).
 * FOR UPDATE SKIP LOCKED + the re-checked conditions in the UPDATE mean two sweepers (or a sweeper and
 * a redelivery) can never claim the same event; each claim increments `attempts`, which fences out
 * the previous holder. Rows come back with `previous_attempts` (claims made before this one).
 */
export async function claimExpiredLeases({
  consumer, workerId, limit = 10, leaseSeconds = 300, backoffBaseSeconds = 30, backoffMaxSeconds = 3600,
  topic = null, merchantId = null,
}, executor) {
  const { rows } = await run(executor, `
    WITH due AS (
      SELECT consumer, event_id
        FROM processed_events pe
       WHERE pe.consumer = $1
         AND pe.status = 'processing'
         AND pe.lease_expires_at < now()
         AND ${reclaimDue('pe', '$5', '$6')}
         AND ($7::text IS NULL OR pe.topic = $7)
         AND ($8::text IS NULL OR pe.merchant_id = $8)
       ORDER BY pe.lease_expires_at
       LIMIT $3
       FOR UPDATE SKIP LOCKED
    )
    UPDATE processed_events pe
       SET attempts = pe.attempts + 1,
           lease_expires_at = now() + make_interval(secs => $4::double precision),
           claimed_by = $2,
           updated_at = now()
      FROM due
     WHERE pe.consumer = due.consumer AND pe.event_id = due.event_id
       AND pe.status = 'processing' AND pe.lease_expires_at < now()
    RETURNING pe.*, pe.attempts - 1 AS previous_attempts`,
  [consumer, workerId, limit, leaseSeconds, backoffBaseSeconds, backoffMaxSeconds, topic, merchantId]);
  return rows;
}

/** Number of 'processing' events whose lease has expired (database clock), for metrics. */
export async function countExpiredLeases({ consumer, topic = null, merchantId = null }, executor) {
  const { rows } = await run(executor, `
    SELECT count(*)::int AS n
      FROM processed_events
     WHERE consumer = $1 AND status = 'processing' AND lease_expires_at < now()
       AND ($2::text IS NULL OR topic = $2) AND ($3::text IS NULL OR merchant_id = $3)`,
  [consumer, topic, merchantId]);
  return rows[0].n;
}

/**
 * What an earlier (possibly crashed) run of a recovery_pipeline event left behind: its case (unique
 * per event since migration 0006) and the case's actions. Cases from before the pipelineEventId stamp
 * are matched by lineage.originalEventId, but only if created after the event was first claimed, so a
 * historical case is never mistaken for this run's.
 */
export async function findPriorPipelineRun(eventId, firstSeenAt, executor) {
  const { rows: decisionRows } = await run(executor, `
    SELECT d.*, t.status AS transaction_status, t.merchant_id, t.amount, t.currency, t.customer_id,
           t.last_recovery_attempt_at
      FROM decisions d
      JOIN transactions t ON t.id = d.transaction_id
     WHERE (d.agent_analyst_response -> 'lineage' ->> 'pipelineEventId') = $1
        OR ((d.agent_analyst_response -> 'lineage' ->> 'originalEventId') = $1
            AND (d.agent_analyst_response -> 'lineage' ->> 'pipelineEventId') IS NULL
            AND $2::timestamptz IS NOT NULL AND d.created_at >= $2::timestamptz)
     ORDER BY d.created_at
     LIMIT 1`,
  [eventId, firstSeenAt || null]);
  const decision = decisionRows[0];
  if (!decision) return null;
  const { rows: actionRows } = await run(executor,
    'SELECT * FROM actions WHERE decision_id = $1 ORDER BY executed_at', [decision.id]);
  return { decision, actions: actionRows };
}

/** Events parked for manual reconciliation (newest first), optionally for one merchant. */
export async function listReconciliationRequired({ merchantId = null, limit = 50 } = {}, executor) {
  const { rows } = await run(executor, `
    SELECT * FROM processed_events
     WHERE status = 'reconciliation_required' AND ($1::text IS NULL OR merchant_id = $1)
     ORDER BY updated_at DESC
     LIMIT $2`,
  [merchantId, limit]);
  return rows;
}

/**
 * Records that an event failed and was routed to the DLQ. Inserts the row if the event was never
 * claimed (e.g. the transaction rolled back). A 'completed' or 'reconciliation_required' row is
 * never changed.
 */
export async function markDeadLettered({ consumer, eventId, result = null, topic = null, partition = null, offset = null, transactionId = null }, executor) {
  await run(executor, `
    INSERT INTO processed_events AS pe (consumer, event_id, status, topic, partition, kafka_offset, transaction_id, result)
    VALUES ($1, $2, 'dead_lettered', $4, $5, $6, $7, $3::jsonb)
    ON CONFLICT (consumer, event_id) DO UPDATE
       SET status = 'dead_lettered', lease_expires_at = NULL, updated_at = now(),
           result = COALESCE(pe.result, '{}'::jsonb) || COALESCE(EXCLUDED.result, '{}'::jsonb)
     WHERE pe.status NOT IN ('completed', 'reconciliation_required')`,
  [consumer, eventId, json(result), topic, partition, offset == null ? null : String(offset), transactionId]);
}

/** Marks a claim as failed so it may be retried (used for replay publishing). */
export async function markFailed({ consumer, eventId, result = null }, executor) {
  await run(executor, `
    UPDATE processed_events
       SET status = 'failed', lease_expires_at = NULL, updated_at = now(),
           result = COALESCE(result, '{}'::jsonb) || COALESCE($3::jsonb, '{}'::jsonb)
     WHERE consumer = $1 AND event_id = $2 AND status = 'processing'`,
  [consumer, eventId, json(result)]);
}

export async function getProcessedEvent(consumer, eventId, executor) {
  const { rows } = await run(executor, 'SELECT * FROM processed_events WHERE consumer = $1 AND event_id = $2', [consumer, eventId]);
  return rows[0] || null;
}
