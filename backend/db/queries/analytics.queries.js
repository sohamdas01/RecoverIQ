/**
 * Read-only analytics statements.
 *
 * Ask RecoverIQ's metrics (including blocked cases, human review rate and failure reasons) are
 * computed by the dashboard summary (dashboard.queries.js), so the dashboard and Ask share one
 * definition. The per-case decision and failure-reason statements that used to live here had
 * different definitions (decision-date window, guardrail-only "blocked", currencies summed
 * together) and were removed. paymentTotals remains as a raw per-payment read used to cross-check
 * answers in tests.
 *
 * Safety model:
 *  - Every statement is a fixed, hand-written SQL string in ANALYTICS_QUERIES. Nothing in a user's
 *    question (or any model output) is ever concatenated into SQL; values travel only as bind
 *    parameters ($1, $2, $3).
 *  - Each statement runs inside `BEGIN TRANSACTION READ ONLY` with a short statement timeout, so
 *    even a mistake in this file cannot write to the database.
 *  - Every statement filters by merchant ($1). A null merchant is only possible for internal
 *    system callers, which resolveScope() gates upstream.
 */
import { pool } from '../index.js';

const STATEMENT_TIMEOUT_MS = 3000;

// $1 = merchant id (or null for system scope), $2 = since (timestamptz or null), $3 = until (or null)
const TX_SCOPE = `($1::text IS NULL OR t.merchant_id = $1)
  AND ($2::timestamptz IS NULL OR t.created_at >= $2)
  AND ($3::timestamptz IS NULL OR t.created_at < $3)`;

export const ANALYTICS_QUERIES = Object.freeze({
  // Money and counts per payment (one row per currency). Amounts come back as text so numeric
  // precision is never lost before formatting.
  paymentTotals: `
    SELECT t.currency,
           COUNT(*)::int                                                              AS payments,
           COUNT(*) FILTER (WHERE t.status = 'recovered')::int                         AS recovered,
           COALESCE(SUM(t.amount) FILTER (WHERE t.status = 'recovered'), 0)::text      AS recovered_amount,
           COUNT(*) FILTER (WHERE t.status NOT IN ('recovered', 'abandoned'))::int     AS open,
           COALESCE(SUM(t.amount) FILTER (WHERE t.status NOT IN ('recovered', 'abandoned')), 0)::text AS open_amount,
           COUNT(*) FILTER (WHERE t.status = 'abandoned')::int                         AS abandoned,
           COALESCE(SUM(t.amount), 0)::text                                            AS total_amount
      FROM transactions t
     WHERE ${TX_SCOPE}
     GROUP BY t.currency
     ORDER BY payments DESC`,
});

/**
 * Runs one statement in a read-only transaction. Internal: callers outside this module go through
 * runAnalyticsQuery(), which only accepts names from ANALYTICS_QUERIES. Exported for tests that
 * prove writes are rejected.
 */
export async function runReadOnlyStatement(sql, params = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * @param {keyof typeof ANALYTICS_QUERIES} name
 * @param {{ merchantId?: string|null, since?: Date|null, until?: Date|null }} params
 */
export async function runAnalyticsQuery(name, { merchantId = null, since = null, until = null } = {}) {
  if (!Object.prototype.hasOwnProperty.call(ANALYTICS_QUERIES, name)) {
    throw new Error(`Unknown analytics query '${name}'`);
  }
  return runReadOnlyStatement(ANALYTICS_QUERIES[name], [
    merchantId || null,
    since ? since.toISOString() : null,
    until ? until.toISOString() : null,
  ]);
}
