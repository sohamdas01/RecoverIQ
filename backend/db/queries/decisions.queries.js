import { db } from '../index.js';
import { decisions, transactions, customers, messages } from '../../../drizzle/schema.js';
import { and, eq, desc, inArray, notInArray, or, sql } from 'drizzle-orm';

// A payment in one of these states is settled: no case on it can ever run again
// (the policy engine and the review service both refuse it).
export const TERMINAL_TRANSACTION_STATUSES = ['recovered', 'abandoned'];

/**
 * Lifecycle rule for settled payments: once a transaction is recovered or abandoned, every case
 * on it that is still waiting for review is closed as 'superseded'.
 *
 * - Conditional on the transaction being terminal in the database, so it is safe to call from any
 *   path, at any time, any number of times (a no-op otherwise).
 * - Nothing is deleted: the row, its agent analysis and policy result stay as they were; a
 *   `supersession` note is appended to agent_analyst_response, and one 'review_superseded'
 *   audit message per closed case is written to messages.
 * - Pass the open database transaction as `executor` to make it atomic with the settling write.
 *
 * @param {string} transactionId
 * @param {{ supersededBy?: string|null, reason: string, executor?: object }} options
 *   supersededBy: the case that settled the payment, if known.
 * @returns {Promise<Array<{ id: string, transactionStatus: string }>>} the cases that were closed
 */
export async function supersedeStaleReviews(transactionId, { supersededBy = null, reason, executor = db } = {}) {
  if (!transactionId) return [];
  const by = supersededBy || null;
  const result = await executor.execute(sql`
    UPDATE decisions d
       SET status = 'superseded',
           agent_analyst_response = COALESCE(d.agent_analyst_response, '{}'::jsonb) || jsonb_build_object(
             'supersession', jsonb_build_object(
               'supersededBy', CASE WHEN d.id = ${by}::text THEN NULL ELSE ${by}::text END,
               'reason', ${reason}::text,
               'transactionStatus', t.status,
               'previousStatus', d.status,
               'supersededAt', now()))
      FROM transactions t
     WHERE t.id = d.transaction_id
       AND d.transaction_id = ${transactionId}
       AND d.status = 'pending_review'
       AND t.status IN ('recovered', 'abandoned')
 RETURNING d.id, t.status AS transaction_status`);

  const closed = (result.rows || result).map((r) => ({ id: r.id, transactionStatus: r.transaction_status }));
  if (closed.length) {
    await executor.insert(messages).values(closed.map((row) => ({
      transactionId,
      eventTaken: 'review_superseded',
      channel: 'system',
      details: {
        caseId: row.id,
        supersededBy: row.id === by ? null : by,
        transactionStatus: row.transactionStatus,
        reason,
        previousStatus: 'pending_review',
        newStatus: 'superseded',
        timestamp: new Date().toISOString(),
      },
    })));
  }
  return closed;
}

export async function createDecision(data) {
  const [decision] = await db.insert(decisions).values({
    transactionId: data.transactionId,
    agentAnalystResponse: data.agentAnalystResponse || {},
    mlScore: data.mlScore,
    recommendedAction: data.recommendedAction,
    guardrailResult: data.guardrailResult,
    finalAction: data.finalAction || data.recommendedAction,
    reasoning: data.reasoning,
    status: data.status || (data.guardrailResult === 'ALLOW' ? 'executed' : data.guardrailResult === 'REQUIRE_APPROVAL' ? 'pending_review' : 'blocked'),
  }).returning();
  return decision;
}

/**
 * @param {string} id
 * @param {{ merchantId?: string }} [scope] Restrict to one merchant's cases (cross-tenant ids read as "not found").
 */
export async function getDecisionById(id, { merchantId } = {}) {
  const [decision] = await db
    .select({
      decision: decisions,
      transaction: transactions,
      customer: customers,
    })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .innerJoin(customers, eq(transactions.customerId, customers.id))
    .where(
      merchantId
        ? and(eq(decisions.id, id), eq(transactions.merchantId, merchantId))
        : eq(decisions.id, id)
    )
    .limit(1);
  return decision || null;
}

/**
 * Cases a reviewer can still act on: pending review AND the payment is not settled. A pending
 * row on a settled payment is a stale leftover that supersedeStaleReviews closes; it is never
 * offered for review, so the queue and its count agree with what approval would accept.
 */
function pendingOpenFilter(merchantId) {
  const pendingOpen = and(
    eq(decisions.status, 'pending_review'),
    notInArray(transactions.status, TERMINAL_TRANSACTION_STATUSES)
  );
  return merchantId ? and(pendingOpen, eq(transactions.merchantId, merchantId)) : pendingOpen;
}

/**
 * @param {{ merchantId?: string }} [scope]
 * @param {{ limit?: number, offset?: number }} [page] No limit = every pending case (the original
 *   behaviour, kept for existing callers). Ordered newest first, ties broken by id so pages never
 *   overlap or skip rows.
 */
export async function getPendingReviewDecisions({ merchantId } = {}, { limit, offset = 0 } = {}) {
  const query = db
    .select({
      decision: decisions,
      transaction: transactions,
      customer: customers,
    })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .innerJoin(customers, eq(transactions.customerId, customers.id))
    .where(pendingOpenFilter(merchantId))
    .orderBy(desc(decisions.createdAt), desc(decisions.id));
  return limit ? query.limit(limit).offset(offset) : query;
}

/**
 * The newest case of one kind across the merchant's COMPLETE dataset (not a recent window), for
 * questions like "Why was the latest case blocked?". Merchant-scoped, parameterized.
 *  - 'blocked': case status 'blocked' (policy block, execution-gate refusal or a blocked review)
 *  - 'review':  waiting for a reviewer (pending AND the payment is not settled)
 * @returns {Promise<{ decision, transaction, customer } | null>}
 */
export async function getLatestCaseByKind({ merchantId } = {}, kind) {
  const kindFilter = kind === 'blocked'
    ? eq(decisions.status, 'blocked')
    : kind === 'review'
      ? pendingOpenFilter(null)
      : null;
  if (!kindFilter) throw new Error(`Unknown case kind '${kind}'`);
  const [row] = await db
    .select({ decision: decisions, transaction: transactions, customer: customers })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .innerJoin(customers, eq(transactions.customerId, customers.id))
    .where(merchantId ? and(kindFilter, eq(transactions.merchantId, merchantId)) : kindFilter)
    .orderBy(desc(decisions.createdAt), desc(decisions.id))
    .limit(1);
  return row || null;
}

/** Number of cases getPendingReviewDecisions would return without a limit (same filter). */
export async function countPendingReviewDecisions({ merchantId } = {}) {
  const [row] = await db
    .select({ count: sql`count(*)::int` })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .where(pendingOpenFilter(merchantId));
  return row?.count ?? 0;
}

export async function updateDecisionStatus(id, status, finalAction) {
  const [updated] = await db
    .update(decisions)
    .set({
      status,
      ...(finalAction ? { finalAction } : {}),
    })
    .where(eq(decisions.id, id))
    .returning();
  return updated;
}

/**
 * Feature #15: the final execution gate refused an action the policy had allowed (retry cooldown or
 * merchant kill switch). The case becomes 'blocked' with no final action, and the refusal is
 * appended as `executionGate` on the stored analysis. The original policy evaluation
 * (guardrail_result and agent_analyst_response.policy) is left exactly as it was.
 */
export async function markDecisionExecutionRejected(id, executionGate) {
  const [updated] = await db
    .update(decisions)
    .set({
      status: 'blocked',
      finalAction: null,
      agentAnalystResponse: sql`COALESCE(${decisions.agentAnalystResponse}, '{}'::jsonb) || ${JSON.stringify({ executionGate })}::jsonb`,
    })
    .where(eq(decisions.id, id))
    .returning();
  return updated || null;
}

/**
 * Looks up decisions by their own ids or by the transactions they belong to.
 * Used to attach audit messages to the right case when the case is older than
 * the "recent decisions" window. Newest first, so the first match per
 * transaction is its latest case.
 */
export async function getDecisionsByIdsOrTransactions({ ids = [], transactionIds = [] } = {}, { merchantId } = {}) {
  const matchers = [];
  if (ids.length) matchers.push(inArray(decisions.id, ids));
  if (transactionIds.length) matchers.push(inArray(decisions.transactionId, transactionIds));
  if (!matchers.length) return [];

  const match = matchers.length === 1 ? matchers[0] : or(...matchers);
  return db
    .select({ decision: decisions })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .where(merchantId ? and(match, eq(transactions.merchantId, merchantId)) : match)
    .orderBy(desc(decisions.createdAt));
}

export async function getRecentDecisions(limit = 50, { merchantId } = {}) {
  const query = db
    .select({
      decision: decisions,
      transaction: transactions,
      customer: customers,
    })
    .from(decisions)
    .innerJoin(transactions, eq(decisions.transactionId, transactions.id))
    .innerJoin(customers, eq(transactions.customerId, customers.id));

  return (merchantId ? query.where(eq(transactions.merchantId, merchantId)) : query)
    .orderBy(desc(decisions.createdAt))
    .limit(limit);
}
