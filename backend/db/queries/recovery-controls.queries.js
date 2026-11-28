/**
 * Persistent recovery controls (feature #15): the merchant kill switch and the per-payment retry
 * cooldown. Both live in PostgreSQL so they survive restarts and are shared by every backend
 * instance; nothing here depends on in-memory state or on Redis being up.
 *
 * Time comparisons use the database clock (now()) so app servers with skewed clocks agree.
 */
import { pool } from '../index.js';

/**
 * Kill-switch and cooldown state for one payment, read in a single query.
 * @returns {Promise<null | { transactionId, merchantId, lastRecoveryAttemptAt: Date|null, dbNow: Date,
 *                           recoveryPaused: boolean, recoveryPausedAt: Date|null, recoveryPausedReason: string|null }>}
 */
export async function getRecoveryControlState(transactionId) {
  const { rows } = await pool.query(
    `SELECT t.id                     AS transaction_id,
            t.merchant_id,
            t.last_recovery_attempt_at,
            m.recovery_paused,
            m.recovery_paused_at,
            m.recovery_paused_reason,
            now()                    AS db_now
       FROM transactions t
       JOIN merchants m ON m.id = t.merchant_id
      WHERE t.id = $1`,
    [transactionId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    transactionId: row.transaction_id,
    merchantId: row.merchant_id,
    lastRecoveryAttemptAt: row.last_recovery_attempt_at,
    dbNow: row.db_now,
    recoveryPaused: row.recovery_paused === true,
    recoveryPausedAt: row.recovery_paused_at,
    recoveryPausedReason: row.recovery_paused_reason,
  };
}

/**
 * Atomically claims the right to make one automated payment attempt.
 *
 * A single UPDATE both checks and stamps the cooldown, so it is safe under concurrency: Postgres
 * row-locks the payment, and a second concurrent claim re-checks the WHERE clause against the
 * already-stamped row and matches nothing. The merchant kill switch is checked in the same
 * statement, so a pause that lands between policy evaluation and execution still wins.
 *
 * @returns {Promise<{ claimed: true, attemptAt: Date } | { claimed: false }>}
 */
export async function claimRecoveryAttempt(transactionId, cooldownMinutes) {
  const { rows } = await pool.query(
    `UPDATE transactions t
        SET last_recovery_attempt_at = now()
       FROM merchants m
      WHERE t.id = $1
        AND m.id = t.merchant_id
        AND m.recovery_paused = false
        AND (t.last_recovery_attempt_at IS NULL
             OR t.last_recovery_attempt_at <= now() - make_interval(mins => $2::int))
  RETURNING t.last_recovery_attempt_at`,
    [transactionId, cooldownMinutes]
  );
  return rows[0] ? { claimed: true, attemptAt: rows[0].last_recovery_attempt_at } : { claimed: false };
}

/**
 * Kill-switch settings for one merchant (null if the merchant does not exist).
 */
export async function getMerchantRecoverySettings(merchantId) {
  const { rows } = await pool.query(
    `SELECT id, name, recovery_paused, recovery_paused_at, recovery_paused_by, recovery_paused_reason
       FROM merchants
      WHERE id = $1`,
    [merchantId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    merchantId: row.id,
    merchantName: row.name,
    recoveryPaused: row.recovery_paused === true,
    recoveryPausedAt: row.recovery_paused_at,
    recoveryPausedBy: row.recovery_paused_by,
    recoveryPausedReason: row.recovery_paused_reason,
  };
}

/**
 * Turns one merchant's kill switch on or off. Callers pass the authenticated merchant id; this
 * never takes a merchant id from request input.
 */
export async function setMerchantRecoveryPaused(merchantId, { paused, changedBy, reason = null }) {
  const { rows } = await pool.query(
    `UPDATE merchants
        SET recovery_paused        = $2,
            recovery_paused_at     = now(),
            recovery_paused_by     = $3,
            recovery_paused_reason = $4
      WHERE id = $1
  RETURNING id`,
    [merchantId, paused === true, changedBy || null, reason]
  );
  if (!rows[0]) return null;
  return getMerchantRecoverySettings(merchantId);
}
