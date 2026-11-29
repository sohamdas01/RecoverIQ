/**
 * Dashboard summary: figures over a merchant's COMPLETE dataset, aggregated in PostgreSQL (the
 * dashboard no longer derives global totals from the latest 100 cases it happens to load).
 * GET /api/dashboard/summary and Ask RecoverIQ both read this one function, so a metric has one
 * definition everywhere.
 *
 * Definitions (they mirror frontend/src/lib/format.js outcomeGroup(); a test asserts they agree):
 *  - case          = one row in decisions; payment = one row in transactions. Only payments with at
 *    least one case are counted (a payment the agents never saw has no outcome yet).
 *  - outcome group of a case, first match wins:
 *      payment recovered            -> 'recovered'
 *      payment abandoned            -> 'closed'
 *      case pending_review          -> 'review'   (so a pending case on a settled payment is never 'review')
 *      case blocked / failed        -> 'stopped'
 *      anything else                -> 'progress'
 *  - "awaiting review" = outcome group 'review' (same rule as the review queue and approval).
 *  - blocked cases = cases whose status is 'blocked', on any payment, whatever happened to the
 *    payment later. Split by where the block happened (guardrail_result is the policy decision
 *    recorded when the case was evaluated, and is never rewritten):
 *      BLOCK            -> blocked by the policy engine when the case was evaluated
 *      REQUIRE_APPROVAL -> blocked when the policy was re-checked on approval
 *      ALLOW            -> refused by the final execution gate (kill switch / retry cooldown)
 *    The outcome group 'stopped' is narrower: blocked or failed cases on payments that are still
 *    open. A blocked case on a payment that another case recovered is in 'recovered'.
 *  - human review = the policy engine required approval when the case was evaluated
 *    (guardrail_result = 'REQUIRE_APPROVAL'). Case rate = such cases / all cases; payment rate =
 *    payments with at least one such case / all payments. Each routed case is in exactly one
 *    review outcome (its current status): awaiting, approved (executed), modified, rejected,
 *    blocked on approval, superseded (payment settled by another case), stale (still pending on a
 *    settled payment) or other.
 *  - failure reasons: transactions.failure_reason, trimmed; missing or blank = 'unknown'. Per
 *    reason: cases on payments with that reason, unique payments, recovered payments, and money
 *    per currency, once per payment.
 *  - money is counted once per payment, never per case: amounts are summed over transactions, and
 *    never across currencies.
 *
 * Every statement is a fixed string; inputs travel only as bind parameters: $1 merchant id,
 * $2/$3 an optional time window on the payment's created_at (null = all time; the dashboard
 * endpoint always passes null, Ask RecoverIQ passes a window for "this week" style questions).
 */
import { pool } from '../index.js';

const TERMINAL = `('recovered', 'abandoned')`;
const TX_WINDOW = `t.merchant_id = $1
       AND ($2::timestamptz IS NULL OR t.created_at >= $2)
       AND ($3::timestamptz IS NULL OR t.created_at < $3)`;

export const OUTCOME_GROUP_SQL = `CASE
           WHEN t.status = 'recovered' THEN 'recovered'
           WHEN t.status = 'abandoned' THEN 'closed'
           WHEN d.status = 'pending_review' THEN 'review'
           WHEN d.status IN ('blocked', 'failed') THEN 'stopped'
           ELSE 'progress'
         END`;

export const UNKNOWN_REASON = 'unknown';
const REASON_SQL = `COALESCE(NULLIF(BTRIM(t.failure_reason), ''), '${UNKNOWN_REASON}')`;

const CASE_TOTALS = `
  WITH c AS (
    SELECT d.transaction_id, d.status AS decision_status, d.guardrail_result AS guardrail,
           t.status AS tx_status, ${OUTCOME_GROUP_SQL} AS grp
      FROM decisions d
      JOIN transactions t ON t.id = d.transaction_id
     WHERE ${TX_WINDOW}
  )
  SELECT COUNT(*)::int                                                                  AS total_cases,
         COUNT(DISTINCT transaction_id)::int                                            AS unique_payments,
         COUNT(*) FILTER (WHERE grp = 'review')::int                                    AS pending_cases,
         COUNT(DISTINCT transaction_id) FILTER (WHERE grp = 'review')::int              AS pending_payments,
         COUNT(*) FILTER (WHERE decision_status = 'pending_review'
                            AND tx_status IN ${TERMINAL})::int                          AS stale_pending_cases,
         COUNT(*) FILTER (WHERE grp = 'recovered')::int                                 AS recovered,
         COUNT(*) FILTER (WHERE grp = 'progress')::int                                  AS progress,
         COUNT(*) FILTER (WHERE grp = 'review')::int                                    AS review,
         COUNT(*) FILTER (WHERE grp = 'stopped')::int                                   AS stopped,
         COUNT(*) FILTER (WHERE grp = 'closed')::int                                    AS closed,
         -- Blocked cases (status 'blocked'), on any payment.
         COUNT(*) FILTER (WHERE decision_status = 'blocked')::int                       AS blocked_cases,
         COUNT(DISTINCT transaction_id) FILTER (WHERE decision_status = 'blocked')::int AS blocked_payments,
         COUNT(*) FILTER (WHERE decision_status = 'blocked' AND guardrail = 'BLOCK')::int            AS blocked_by_policy,
         COUNT(*) FILTER (WHERE decision_status = 'blocked' AND guardrail = 'REQUIRE_APPROVAL')::int AS blocked_on_approval,
         COUNT(*) FILTER (WHERE decision_status = 'blocked' AND guardrail = 'ALLOW')::int            AS blocked_by_gate,
         COUNT(*) FILTER (WHERE decision_status = 'blocked' AND tx_status = 'recovered')::int        AS blocked_on_recovered,
         COUNT(*) FILTER (WHERE decision_status = 'blocked' AND tx_status = 'abandoned')::int        AS blocked_on_closed,
         -- Human review: the policy required approval when the case was evaluated.
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL')::int                                 AS review_cases,
         COUNT(DISTINCT transaction_id) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL')::int           AS review_payments,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND grp = 'review')::int              AS review_awaiting,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'executed')::int   AS review_approved,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'modified')::int   AS review_modified,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'rejected')::int   AS review_rejected,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'blocked')::int    AS review_blocked,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'superseded')::int AS review_superseded,
         COUNT(*) FILTER (WHERE guardrail = 'REQUIRE_APPROVAL' AND decision_status = 'pending_review'
                            AND tx_status IN ${TERMINAL})::int                                       AS review_stale
    FROM c`;

// One row per currency; each payment is one transactions row, so nothing is counted twice.
const PAYMENT_TOTALS = `
  SELECT t.currency,
         COUNT(*)::int                                                                  AS payments,
         COUNT(*) FILTER (WHERE t.status = 'recovered')::int                            AS recovered_payments,
         COALESCE(SUM(t.amount) FILTER (WHERE t.status = 'recovered'), 0)::text         AS recovered_amount,
         COUNT(*) FILTER (WHERE t.status NOT IN ${TERMINAL})::int                       AS open_payments,
         COALESCE(SUM(t.amount) FILTER (WHERE t.status NOT IN ${TERMINAL}), 0)::text    AS open_amount,
         COUNT(*) FILTER (WHERE t.status = 'abandoned')::int                            AS closed_payments,
         COALESCE(SUM(t.amount) FILTER (WHERE t.status = 'abandoned'), 0)::text         AS closed_amount
    FROM transactions t
   WHERE ${TX_WINDOW}
     AND EXISTS (SELECT 1 FROM decisions d WHERE d.transaction_id = t.id)
   GROUP BY t.currency
   ORDER BY payments DESC, t.currency`;

// One row per (reason, currency). p has one row per payment (grouped by its primary key) carrying
// its case count, so amounts are summed once per payment while cases are still counted.
const FAILURE_REASONS = `
  WITH p AS (
    SELECT t.id, ${REASON_SQL} AS reason, t.currency, t.status, t.amount, COUNT(d.id)::int AS cases
      FROM transactions t
      JOIN decisions d ON d.transaction_id = t.id
     WHERE ${TX_WINDOW}
     GROUP BY t.id
  )
  SELECT reason,
         currency,
         SUM(cases)::int                                                                AS cases,
         COUNT(*)::int                                                                  AS payments,
         COUNT(*) FILTER (WHERE status = 'recovered')::int                              AS recovered_payments,
         COALESCE(SUM(amount), 0)::text                                                 AS amount,
         COALESCE(SUM(amount) FILTER (WHERE status = 'recovered'), 0)::text             AS recovered_amount
    FROM p
   GROUP BY reason, currency`;

const money = (text) => Math.round(Number(text) * 100) / 100;
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

/** Rows of FAILURE_REASONS -> one entry per reason, most failed payments first, currencies apart. */
export function buildFailureReasons(rows) {
  const byReason = new Map();
  for (const r of rows) {
    const entry = byReason.get(r.reason) || { reason: r.reason, cases: 0, payments: 0, recoveredPayments: 0, byCurrency: [] };
    entry.cases += r.cases;
    entry.payments += r.payments;
    entry.recoveredPayments += r.recovered_payments;
    entry.byCurrency.push({
      currency: r.currency,
      payments: r.payments,
      recoveredPayments: r.recovered_payments,
      amount: money(r.amount),
      recoveredAmount: money(r.recovered_amount),
    });
    byReason.set(r.reason, entry);
  }
  return [...byReason.values()]
    .map((e) => ({
      ...e,
      paymentRecoveryRate: pct(e.recoveredPayments, e.payments),
      byCurrency: e.byCurrency.sort((a, b) => b.payments - a.payments || a.currency.localeCompare(b.currency)),
    }))
    .sort((a, b) => b.payments - a.payments || b.cases - a.cases || a.reason.localeCompare(b.reason));
}

/**
 * @param {{ merchantId: string }} scope always the authenticated merchant
 * @param {{ since?: Date|null, until?: Date|null }} [window] payments created in [since, until)
 */
export async function getDashboardSummary({ merchantId } = {}, { since = null, until = null } = {}) {
  if (!merchantId) {
    const err = new Error('Dashboard summary requires a merchant scope');
    err.statusCode = 403;
    throw err;
  }
  const client = await pool.connect();
  try {
    // One read-only snapshot, so case, payment and reason figures are taken at the same instant.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const params = [merchantId, since ? since.toISOString() : null, until ? until.toISOString() : null];
    const { rows: [c] } = await client.query(CASE_TOTALS, params);
    const { rows: currencies } = await client.query(PAYMENT_TOTALS, params);
    const { rows: reasonRows } = await client.query(FAILURE_REASONS, params);
    await client.query('COMMIT');

    const byCurrency = currencies.map((r) => ({
      currency: r.currency,
      payments: r.payments,
      recoveredPayments: r.recovered_payments,
      recoveredAmount: money(r.recovered_amount),
      openPayments: r.open_payments,
      openAmount: money(r.open_amount),
      closedPayments: r.closed_payments,
      closedAmount: money(r.closed_amount),
    }));
    const sum = (key) => byCurrency.reduce((acc, row) => acc + row[key], 0);
    const recoveredPayments = sum('recoveredPayments');
    const closedPayments = sum('closedPayments');
    const primary = byCurrency[0] || null;

    const reviewOutcomes = {
      awaiting: c.review_awaiting,
      approved: c.review_approved,
      modified: c.review_modified,
      rejected: c.review_rejected,
      blocked: c.review_blocked,
      superseded: c.review_superseded,
      staleOnSettledPayments: c.review_stale,
    };
    reviewOutcomes.other = c.review_cases - Object.values(reviewOutcomes).reduce((a, b) => a + b, 0);
    // A reviewer acted on these: approved, modified, rejected, or approved/modified and then blocked
    // when the policy was re-checked before running.
    const reviewed = c.review_approved + c.review_modified + c.review_rejected + c.review_blocked;

    return {
      generatedAt: new Date().toISOString(),
      window: { since: params[1], until: params[2] },
      cases: { total: c.total_cases, uniquePayments: c.unique_payments },
      pendingReview: {
        cases: c.pending_cases,
        payments: c.pending_payments,
        // Pending rows on payments that are already settled: never offered for review, shown for audit.
        staleCasesOnSettledPayments: c.stale_pending_cases,
      },
      outcomes: {
        recovered: c.recovered,
        progress: c.progress,
        review: c.review,
        stopped: c.stopped,
        closed: c.closed,
      },
      blocked: {
        cases: c.blocked_cases,
        payments: c.blocked_payments,
        byStage: {
          policy: c.blocked_by_policy,
          approvalRecheck: c.blocked_on_approval,
          executionGate: c.blocked_by_gate,
          other: c.blocked_cases - c.blocked_by_policy - c.blocked_on_approval - c.blocked_by_gate,
        },
        // Blocked cases whose payment was settled anyway (by another case, or closed). The outcome
        // breakdown shows these as recovered / closed, so outcomes.stopped is the open remainder.
        onRecoveredPayments: c.blocked_on_recovered,
        onClosedPayments: c.blocked_on_closed,
        onOpenPayments: c.blocked_cases - c.blocked_on_recovered - c.blocked_on_closed,
        caseRate: pct(c.blocked_cases, c.total_cases),
      },
      humanReview: {
        cases: { routed: c.review_cases, total: c.total_cases, rate: pct(c.review_cases, c.total_cases) },
        payments: { routed: c.review_payments, total: c.unique_payments, rate: pct(c.review_payments, c.unique_payments) },
        outcomes: reviewOutcomes,
        // Of the routed cases a reviewer acted on, the share that went ahead (approved or modified).
        approvalRate: pct(c.review_approved + c.review_modified, reviewed),
        decidedByReviewer: reviewed,
      },
      failureReasons: buildFailureReasons(reasonRows),
      payments: {
        total: c.unique_payments,
        recovered: recoveredPayments,
        closed: closedPayments,
        open: c.unique_payments - recoveredPayments - closedPayments,
      },
      recoveryRate: {
        // Share of payments recovered, and of cases whose payment was recovered.
        payments: pct(recoveredPayments, c.unique_payments),
        cases: pct(c.recovered, c.total_cases),
      },
      revenue: {
        // Headline figures are in the merchant's main currency; other currencies are never summed in.
        currency: primary?.currency || 'INR',
        recovered: primary?.recoveredAmount || 0,
        recoveredPayments: primary?.recoveredPayments || 0,
        atRisk: primary?.openAmount || 0,
        atRiskPayments: primary?.openPayments || 0,
        multipleCurrencies: byCurrency.length > 1,
        byCurrency,
      },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
