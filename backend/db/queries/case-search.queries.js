/**
 * Server-side search, filtering and pagination of recovery cases over a merchant's COMPLETE
 * dataset (the Recovery Cases page used to filter only the latest 100 cases in the browser).
 *
 * Semantics match the page's previous client-side filter (frontend/src/lib/format.js filterCases):
 *  - search: case-insensitive substring of the case id, payment (transaction) id, customer name,
 *    customer email, failure reason code, or the failure reason as displayed ("Card expired" /
 *    "Network timeout"); the caller passes the reason codes whose display label matches.
 *  - policy: the policy verdict recorded on the case (guardrail_result).
 *  - view:   the outcome group, the same CASE as the dashboard summary (OUTCOME_GROUP_SQL).
 * Tab counts are taken over search + policy (not the view), so each tab's number equals what it
 * shows, as before. Counts never depend on the page.
 *
 * Every statement is built with drizzle: values are bind parameters, never concatenated; the only
 * raw SQL is the fixed OUTCOME_GROUP_SQL. Every query is scoped to the merchant.
 *
 * Ordering is newest first with the case id as tie-breaker, so pages neither overlap nor skip
 * rows. `asOf` (optional) freezes the set to cases created at or before that instant, so paging
 * while new cases arrive keeps the same rows and counts.
 */
import { and, desc, eq, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../index.js';
import { decisions, transactions, customers } from '../../../drizzle/schema.js';
import { OUTCOME_GROUP_SQL } from './dashboard.queries.js';

export const CASE_VIEWS = Object.freeze(['all', 'recovered', 'progress', 'review', 'stopped', 'closed']);
export const CASE_POLICIES = Object.freeze(['ALL', 'ALLOW', 'REQUIRE_APPROVAL', 'BLOCK']);

// Aliases d / t / c are the names OUTCOME_GROUP_SQL refers to, so the summary's classification is
// reused verbatim rather than restated.
const d = alias(decisions, 'd');
const t = alias(transactions, 't');
const c = alias(customers, 'c');
const OUTCOME_GROUP = sql.raw(OUTCOME_GROUP_SQL);

/** LIKE pattern for a literal substring: %, _ and \ in the user's text match themselves. */
export function containsPattern(text) {
  return `%${String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function matchingFilter({ merchantId, search, reasonCodes = [], policy, asOf }) {
  const conditions = [eq(t.merchantId, merchantId)];
  if (policy && policy !== 'ALL') conditions.push(eq(d.guardrailResult, policy));
  if (asOf) conditions.push(lte(d.createdAt, asOf));
  if (search) {
    const p = containsPattern(search);
    const fields = [
      ilike(d.id, p),
      ilike(t.id, p),
      ilike(c.name, p),
      ilike(c.email, p),
      ilike(t.failureReason, p),
      // Reasons without a curated label display as the code with spaces ("network timeout").
      ilike(sql`replace(${t.failureReason}, '_', ' ')`, p),
    ];
    if (reasonCodes.length) fields.push(inArray(t.failureReason, reasonCodes));
    conditions.push(or(...fields));
  }
  return and(...conditions);
}

/**
 * @param {{ merchantId: string }} scope always the authenticated merchant
 * @param {{ search?: string, reasonCodes?: string[], policy?: string, view?: string,
 *           limit: number, offset: number, asOf?: Date|null }} query
 * @returns {Promise<{ rows: Array<{decision, transaction, customer}>, counts: Object,
 *           total: number, uniquePayments: number }>}
 */
export async function searchCases({ merchantId } = {}, { search = '', reasonCodes = [], policy = 'ALL', view = 'all', limit, offset = 0, asOf = null } = {}) {
  if (!merchantId) {
    const err = new Error('Case search requires a merchant scope');
    err.statusCode = 403;
    throw err;
  }
  if (!CASE_VIEWS.includes(view)) throw new Error(`Unknown case view '${view}'`);
  if (!CASE_POLICIES.includes(policy)) throw new Error(`Unknown policy filter '${policy}'`);

  const where = matchingFilter({ merchantId, search, reasonCodes, policy, asOf });
  const inView = view === 'all' ? sql`TRUE` : sql`${OUTCOME_GROUP} = ${view}`;

  // Counts and page come from one read-only snapshot, so they always describe the same rows.
  return db.transaction(async (tx) => {
    // One aggregate over the matching set: every tab count plus unique payments in the selected
    // view. Independent of limit/offset.
    const [counts] = await tx
      .select({
        all: sql`count(*)::int`,
        recovered: sql`(count(*) FILTER (WHERE ${OUTCOME_GROUP} = 'recovered'))::int`,
        progress: sql`(count(*) FILTER (WHERE ${OUTCOME_GROUP} = 'progress'))::int`,
        review: sql`(count(*) FILTER (WHERE ${OUTCOME_GROUP} = 'review'))::int`,
        stopped: sql`(count(*) FILTER (WHERE ${OUTCOME_GROUP} = 'stopped'))::int`,
        closed: sql`(count(*) FILTER (WHERE ${OUTCOME_GROUP} = 'closed'))::int`,
        uniquePayments: sql`(count(DISTINCT ${t.id}) FILTER (WHERE ${inView}))::int`,
      })
      .from(d)
      .innerJoin(t, eq(d.transactionId, t.id))
      .innerJoin(c, eq(t.customerId, c.id))
      .where(where);

    const rows = await tx
      .select({ decision: d, transaction: t, customer: c })
      .from(d)
      .innerJoin(t, eq(d.transactionId, t.id))
      .innerJoin(c, eq(t.customerId, c.id))
      .where(view === 'all' ? where : and(where, inView))
      .orderBy(desc(d.createdAt), desc(d.id))
      .limit(limit)
      .offset(offset);

    const { uniquePayments, ...tabs } = counts;
    return { rows, counts: tabs, total: tabs[view], uniquePayments };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
