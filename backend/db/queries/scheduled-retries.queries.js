/**
 * Durable delayed-retry jobs (feature #19).
 *
 * A successful `schedule_retry` action row in `actions` IS the job; there is no separate queue table.
 * Workers share the queue safely:
 *  - claimDueRetries() uses `FOR UPDATE SKIP LOCKED`, so concurrent workers never claim the same row;
 *  - a claim is a lease (job_locked_by / job_locked_at). Every state change after the claim checks
 *    the lease, so a worker whose lease was recovered cannot overwrite the job afterwards;
 *  - recoverStaleJobs() returns jobs from crashed or stalled workers to the queue (bounded by
 *    job_attempts) or fails them.
 * All times come from the database clock and are stored as timestamptz (UTC).
 */
import { pool } from '../index.js';

export const JOB_STATUSES = Object.freeze({
  SCHEDULED: 'scheduled',
  PROCESSING: 'processing',
  EXECUTED: 'executed',
  BLOCKED: 'blocked',
  SKIPPED: 'skipped',
  FAILED: 'failed',
});

const json = (value) => JSON.stringify(value || {});

/**
 * Turns a schedule_retry action row into a scheduled job.
 */
export async function markActionScheduled(actionId, scheduledFor, meta = {}) {
  const { rows } = await pool.query(
    `UPDATE actions
        SET scheduled_for = $2,
            job_status    = 'scheduled',
            job_attempts  = 0,
            job_locked_by = NULL,
            job_locked_at = NULL,
            job_result    = COALESCE(job_result, '{}'::jsonb) || jsonb_build_object('scheduledAt', now()) || $3::jsonb
      WHERE id = $1 AND tool_name = 'schedule_retry'
  RETURNING id, scheduled_for, job_status`,
    [actionId, scheduledFor, json(meta)]
  );
  return rows[0] || null;
}

/**
 * Atomically claims up to `limit` due jobs for one worker. `merchantId` optionally restricts the
 * worker to one merchant's jobs (sharding / isolated tests); null means every merchant.
 * @returns rows with the claimed job and the payment it belongs to
 */
export async function claimDueRetries(workerId, limit = 10, merchantId = null) {
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT a.id
         FROM actions a
        WHERE a.job_status = 'scheduled'
          AND a.scheduled_for <= now()
          AND ($3::text IS NULL OR EXISTS (
                 SELECT 1 FROM decisions sd JOIN transactions st ON st.id = sd.transaction_id
                  WHERE sd.id = a.decision_id AND st.merchant_id = $3))
        ORDER BY a.scheduled_for, a.id
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE actions a
        SET job_status    = 'processing',
            job_locked_by = $1,
            job_locked_at = now(),
            job_attempts  = a.job_attempts + 1
       FROM due, decisions d
      WHERE a.id = due.id
        AND d.id = a.decision_id
  RETURNING a.id, a.decision_id, d.transaction_id, a.scheduled_for, a.executed_at AS scheduled_at,
            a.job_attempts, a.job_result, a.tool_params, a.job_locked_at AS claimed_at`,
    [workerId, limit, merchantId]
  );
  return rows;
}

/**
 * Final state for a claimed job. Only the worker holding the lease can finish it.
 */
export async function finishJob(id, workerId, status, { error = null, result = {} } = {}) {
  const { rows } = await pool.query(
    `UPDATE actions
        SET job_status      = $3,
            job_finished_at = now(),
            job_locked_by   = NULL,
            job_locked_at   = NULL,
            job_last_error  = $4,
            job_result      = COALESCE(job_result, '{}'::jsonb) || $5::jsonb
      WHERE id = $1 AND job_status = 'processing' AND job_locked_by = $2
  RETURNING id, job_status`,
    [id, workerId, status, error, json(result)]
  );
  return rows[0] || null;
}

/**
 * Puts a claimed job back in the queue for `scheduledFor` (transient error or deferral).
 */
export async function rescheduleJob(id, workerId, scheduledFor, { error = null, result = {} } = {}) {
  const { rows } = await pool.query(
    `UPDATE actions
        SET job_status     = 'scheduled',
            scheduled_for  = $3,
            job_locked_by  = NULL,
            job_locked_at  = NULL,
            job_last_error = $4,
            job_result     = COALESCE(job_result, '{}'::jsonb) || $5::jsonb
      WHERE id = $1 AND job_status = 'processing' AND job_locked_by = $2
  RETURNING id, job_status, scheduled_for`,
    [id, workerId, scheduledFor, error, json(result)]
  );
  return rows[0] || null;
}

/**
 * Returns jobs whose lease expired (worker crashed or stalled) to the queue, or fails them once they
 * have used all their attempts, so a poison job cannot loop forever.
 */
export async function recoverStaleJobs(leaseSeconds, maxAttempts, merchantId = null) {
  const { rows } = await pool.query(
    `UPDATE actions a
        SET job_status      = CASE WHEN a.job_attempts >= $2 THEN 'failed' ELSE 'scheduled' END,
            job_finished_at = CASE WHEN a.job_attempts >= $2 THEN now() ELSE NULL END,
            job_last_error  = 'Worker lease expired (worker crashed or stalled) after attempt ' || a.job_attempts,
            job_locked_by   = NULL,
            job_locked_at   = NULL
      WHERE a.job_status = 'processing'
        AND a.job_locked_at < now() - make_interval(secs => $1::double precision)
        AND ($3::text IS NULL OR EXISTS (
                 SELECT 1 FROM decisions sd JOIN transactions st ON st.id = sd.transaction_id
                  WHERE sd.id = a.decision_id AND st.merchant_id = $3))
  RETURNING a.id, a.job_status`,
    [leaseSeconds, maxAttempts, merchantId]
  );
  return rows;
}

/**
 * The retry decision a previous run of this job already created, if any. Used so a job recovered
 * from a crashed worker never runs the pipeline (and a payment attempt) a second time.
 * `runKey` is `<jobId>:<cooldownDeferrals>`: the same across crash re-claims, new after a deferral.
 */
export async function findRetryDecisionForJob(jobId, runKey) {
  const { rows } = await pool.query(
    `SELECT d.id, d.status, d.guardrail_result, d.recommended_action,
            d.agent_analyst_response -> 'policy' AS policy,
            d.agent_analyst_response -> 'executionGate' AS execution_gate,
            (SELECT a.status FROM actions a WHERE a.decision_id = d.id ORDER BY a.executed_at DESC LIMIT 1) AS action_status
       FROM decisions d
      WHERE d.agent_analyst_response -> 'lineage' ->> 'scheduledRetryJobId' = $1
        AND d.agent_analyst_response -> 'lineage' ->> 'scheduledRetryRunKey' = $2
      ORDER BY d.created_at DESC
      LIMIT 1`,
    [jobId, runKey]
  );
  return rows[0] || null;
}

/**
 * Finished jobs whose outcome event could not be published yet (e.g. Kafka was down).
 */
export async function listUnpublishedOutcomes(limit, maxPublishAttempts, merchantId = null) {
  const { rows } = await pool.query(
    `SELECT a.id, a.job_result
       FROM actions a
      WHERE a.job_status IN ('executed', 'blocked')
        AND a.job_result ->> 'outcomePublished' = 'false'
        AND COALESCE((a.job_result ->> 'publishAttempts')::int, 0) < $2
        AND ($3::text IS NULL OR EXISTS (
                 SELECT 1 FROM decisions sd JOIN transactions st ON st.id = sd.transaction_id
                  WHERE sd.id = a.decision_id AND st.merchant_id = $3))
      ORDER BY a.job_finished_at
      LIMIT $1`,
    [limit, maxPublishAttempts, merchantId]
  );
  return rows;
}

export async function recordOutcomePublish(id, { published, attempts, error = null }) {
  await pool.query(
    `UPDATE actions
        SET job_result = COALESCE(job_result, '{}'::jsonb)
                         || jsonb_build_object('outcomePublished', $2::boolean, 'publishAttempts', $3::int, 'publishError', $4::text)
      WHERE id = $1`,
    [id, published, attempts, error]
  );
}

/**
 * Scheduled-retry job state for a case (shown on the case page).
 */
export async function getScheduledRetryForDecision(decisionId) {
  const { rows } = await pool.query(
    `SELECT id, scheduled_for, job_status, job_attempts, job_finished_at, job_last_error, job_result
       FROM actions
      WHERE decision_id = $1 AND job_status IS NOT NULL
      ORDER BY executed_at DESC
      LIMIT 1`,
    [decisionId]
  );
  return rows[0] || null;
}
