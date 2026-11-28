/**
 * Transactional outbox (table event_outbox, migration 0007).
 *
 * A Kafka message is inserted here in the SAME database transaction as the business change that
 * produces it. After commit the caller publishes it inline (fast path); if that fails, or the process
 * dies before it can, the outbox relay (kafka/outbox-relay.worker.js) publishes it later. An accepted
 * event can therefore never be lost between "saved" and "published".
 *
 * Delivery is at-least-once: a message may be published twice (inline + relay after a crash between
 * publish and marking). Every consumer de-duplicates by eventId (processed_events), so that is safe.
 */
import { sql } from 'drizzle-orm';
import { pool } from '../db/index.js';
import { eventOutbox } from '../../drizzle/schema.js';
import { config } from '../services/config/index.js';
import { publishPaymentEvent, publishOutcomeEvent } from './producer.js';
import { metrics } from '../services/metrics/index.js';

export const OUTBOX_KINDS = Object.freeze({
  PAYMENT_EVENT: 'payment_event',
  OUTCOME_EVENT: 'outcome_event',
});

/** The topic a kind is published to (from config, so test runs use their isolated topics). */
export function topicForKind(kind) {
  if (kind === OUTBOX_KINDS.PAYMENT_EVENT) return config.kafka.paymentEventsTopic;
  if (kind === OUTBOX_KINDS.OUTCOME_EVENT) return config.kafka.recoveryOutcomesTopic;
  throw new Error(`Unknown outbox kind '${kind}'`);
}

const DEFAULT_PUBLISHERS = Object.freeze({
  [OUTBOX_KINDS.PAYMENT_EVENT]: (payload) => publishPaymentEvent(payload),
  [OUTBOX_KINDS.OUTCOME_EVENT]: (payload) => publishOutcomeEvent(payload),
});
let publishers = { ...DEFAULT_PUBLISHERS };

/** Test seam: replace the Kafka publishers (pass nothing to restore the real ones). */
export function __setOutboxPublishersForTests(overrides = null) {
  publishers = { ...DEFAULT_PUBLISHERS, ...(overrides || {}) };
}

/**
 * Inserts a message into the outbox inside the caller's transaction. `executor` is either a pg
 * client inside BEGIN (has .query) or a drizzle transaction. Idempotent on (topic, eventId).
 *
 * `inlineGraceSeconds`: the relay leaves the row alone for this long, so the caller's inline publish
 * normally does the job and the relay only steps in after a failure or crash.
 */
export async function enqueueOutbox({ kind, payload, source = null, merchantId = null, transactionId = null, messageKey = null, inlineGraceSeconds = null }, executor) {
  const topic = topicForKind(kind);
  const grace = inlineGraceSeconds ?? config.outbox.inlineGraceSeconds;
  const eventId = payload?.eventId;
  if (!eventId) throw new Error('Outbox payload needs an eventId');
  const key = messageKey || payload.transactionId || null;

  if (typeof executor?.query === 'function') {
    await executor.query(
      `INSERT INTO event_outbox (id, topic, kind, event_id, message_key, payload, source, merchant_id, transaction_id, next_attempt_at)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5::jsonb, $6, $7, $8, now() + make_interval(secs => $9::double precision))
       ON CONFLICT (topic, event_id) DO NOTHING`,
      [topic, kind, eventId, key, JSON.stringify(payload), source, merchantId, transactionId, grace]
    );
  } else {
    await executor.insert(eventOutbox).values({
      topic, kind, eventId, messageKey: key, payload, source, merchantId, transactionId,
      nextAttemptAt: sql`now() + make_interval(secs => ${grace}::double precision)`,
    }).onConflictDoNothing();
  }
  return { topic, kind, eventId };
}

/** Publishes one outbox message to Kafka (no database writes). */
export async function publishOutboxMessage(kind, payload) {
  const publish = publishers[kind];
  if (!publish) throw new Error(`No publisher for outbox kind '${kind}'`);
  return publish(payload);
}

/** Marks a message published. Returns true if this call moved it from pending. */
export async function markOutboxPublished({ topic, eventId }, path = 'inline') {
  const { rowCount, rows } = await pool.query(
    `UPDATE event_outbox
        SET status = 'published', published_at = now(), locked_by = NULL, locked_until = NULL
      WHERE topic = $1 AND event_id = $2 AND status = 'pending'
  RETURNING kind`,
    [topic, eventId]
  );
  if (rowCount === 1) metrics.recordOutboxPublished(rows[0].kind, path);
  return rowCount === 1;
}

/**
 * Publishes a just-committed outbox message inline. Never throws: on failure the message stays
 * pending for the relay. Returns { published, publishResult?, error? }.
 */
export async function publishNow({ kind, topic, eventId, payload }) {
  try {
    const publishResult = await publishOutboxMessage(kind, payload);
    await markOutboxPublished({ topic, eventId }, 'inline').catch(() => {});
    return { published: true, publishResult };
  } catch (err) {
    metrics.recordOutboxPublishFailure(kind, 'inline');
    await pool.query(
      `UPDATE event_outbox SET last_error = $3, next_attempt_at = LEAST(next_attempt_at, now())
        WHERE topic = $1 AND event_id = $2 AND status = 'pending'`,
      [topic, eventId, String(err.message || err).slice(0, 1000)]
    ).catch(() => {});
    return { published: false, error: err };
  }
}

/**
 * Relay: atomically claims due pending messages (FOR UPDATE SKIP LOCKED + lease), so several relays
 * never publish the same row concurrently. Only the given topics are claimed.
 */
export async function claimPendingOutbox({ workerId, topics, limit = 50, leaseSeconds = 60, merchantId = null }) {
  const { rows } = await pool.query(
    `UPDATE event_outbox o
        SET locked_by = $2, locked_until = now() + make_interval(secs => $4::double precision), attempts = o.attempts + 1
      WHERE o.id IN (
            SELECT id FROM event_outbox
             WHERE status = 'pending'
               AND next_attempt_at <= now()
               AND (locked_until IS NULL OR locked_until < now())
               AND topic = ANY($1::text[])
               AND ($5::text IS NULL OR merchant_id = $5)
             ORDER BY created_at
             LIMIT $3
             FOR UPDATE SKIP LOCKED)
        AND o.status = 'pending'
  RETURNING o.*`,
    [topics, workerId, limit, leaseSeconds, merchantId]
  );
  return rows;
}

/** Relay: a publish failed. Exponential backoff (database clock), lease released. */
export async function recordOutboxFailure({ id, workerId, error, backoffBaseSeconds, backoffMaxSeconds }) {
  await pool.query(
    `UPDATE event_outbox
        SET last_error = $3, locked_by = NULL, locked_until = NULL,
            next_attempt_at = now() + make_interval(secs => LEAST($5::double precision, $4::double precision * power(2, GREATEST(attempts - 1, 0))))
      WHERE id = $1 AND locked_by = $2 AND status = 'pending'`,
    [id, workerId, String(error || '').slice(0, 1000), backoffBaseSeconds, backoffMaxSeconds]
  );
}

/** Relay: marks a claimed row published (fenced by the lease holder). */
export async function markClaimedPublished({ id, workerId }) {
  const { rowCount } = await pool.query(
    `UPDATE event_outbox SET status = 'published', published_at = now(), locked_by = NULL, locked_until = NULL
      WHERE id = $1 AND status = 'pending' AND (locked_by = $2 OR locked_by IS NULL)`,
    [id, workerId]
  );
  return rowCount === 1;
}

export async function countPendingOutbox({ topics, merchantId = null }) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n, COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::double precision AS oldest_seconds
       FROM event_outbox WHERE status = 'pending' AND topic = ANY($1::text[]) AND ($2::text IS NULL OR merchant_id = $2)`,
    [topics, merchantId]
  );
  return { pending: rows[0].n, oldestSeconds: Number(rows[0].oldest_seconds) };
}

export async function getOutboxMessage(topic, eventId) {
  const { rows } = await pool.query('SELECT * FROM event_outbox WHERE topic = $1 AND event_id = $2', [topic, eventId]);
  return rows[0] || null;
}
