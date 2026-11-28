import { getRecentDecisions, getDecisionById, getPendingReviewDecisions, countPendingReviewDecisions } from '../../db/queries/decisions.queries.js';
import { ReviewService } from '../../services/review/index.js';
import { ObservabilityService } from '../../services/observability/index.js';
import { parseLimit, parseOffset, merchantScope } from '../utils/http.js';
import { searchCases, CASE_VIEWS, CASE_POLICIES } from '../../db/queries/case-search.queries.js';
import { REASON_LABELS } from '../../services/ask/analytics.service.js';

const SEARCH_MAX_LENGTH = 200;
const SEARCH_PAGE_DEFAULT = 25;
const SEARCH_PAGE_MAX = 100;

const badRequest = (res, message) => res.status(400).json({ success: false, code: 'INVALID_QUERY', message });

/**
 * GET /api/decisions/search?q=&policy=&view=&limit=&offset=&asOf=
 * Search, filter and page through the merchant's COMPLETE case history (see
 * db/queries/case-search.queries.js). The merchant comes only from the verified token.
 * Response: data (this page), counts (per outcome tab over search + policy), total (matching
 * cases in the selected view), uniquePayments (in that view), limit, offset, asOf.
 */
export async function searchDecisions(req, res, next) {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length > SEARCH_MAX_LENGTH) return badRequest(res, `Search text must be at most ${SEARCH_MAX_LENGTH} characters.`);
    const policy = req.query.policy === undefined ? 'ALL' : String(req.query.policy);
    if (!CASE_POLICIES.includes(policy)) return badRequest(res, `policy must be one of ${CASE_POLICIES.join(', ')}.`);
    const view = req.query.view === undefined ? 'all' : String(req.query.view);
    if (!CASE_VIEWS.includes(view)) return badRequest(res, `view must be one of ${CASE_VIEWS.join(', ')}.`);

    let asOf;
    if (req.query.asOf !== undefined) {
      asOf = new Date(String(req.query.asOf));
      if (Number.isNaN(asOf.getTime())) return badRequest(res, 'asOf must be an ISO timestamp.');
    } else {
      // A new result set: freeze it now, so the next pages (sent with this asOf) neither gain nor
      // lose rows when new cases arrive.
      asOf = new Date();
    }

    const limit = parseLimit(req.query.limit, SEARCH_PAGE_DEFAULT, SEARCH_PAGE_MAX);
    const offset = parseOffset(req.query.offset);
    // The table shows reasons by their label ("Suspected fraud"), so a label match finds the code.
    const needle = q.toLowerCase();
    const reasonCodes = needle
      ? Object.entries(REASON_LABELS).filter(([, label]) => label.toLowerCase().includes(needle)).map(([code]) => code)
      : [];

    const result = await searchCases(merchantScope(req), { search: q, reasonCodes, policy, view, limit, offset, asOf });
    return res.status(200).json({
      success: true,
      count: result.rows.length,
      total: result.total,
      uniquePayments: result.uniquePayments,
      counts: result.counts,
      limit,
      offset,
      asOf: asOf.toISOString(),
      data: result.rows,
    });
  } catch (error) {
    next(error);
  }
}

export async function listDecisions(req, res, next) {
  try {
    const limit = parseLimit(req.query.limit);
    const pendingOnly = req.query.pending === 'true';
    const scope = merchantScope(req);

    if (pendingOnly) {
      // The review queue. `limit` used to be ignored here (only the recent-cases branch read it).
      // Now limit/offset page through the queue when given; without `limit` the full queue is
      // returned as before, so existing callers are unaffected. `total` is always the full size.
      const paged = req.query.limit !== undefined;
      const offset = paged ? parseOffset(req.query.offset) : 0;
      const [rows, total] = await Promise.all([
        getPendingReviewDecisions(scope, paged ? { limit, offset } : {}),
        countPendingReviewDecisions(scope),
      ]);
      return res.status(200).json({
        success: true,
        count: rows.length,
        total,
        ...(paged ? { limit, offset } : {}),
        data: rows,
      });
    }

    const decisions = await getRecentDecisions(limit, scope);
    return res.status(200).json({
      success: true,
      count: decisions.length,
      data: decisions,
    });
  } catch (error) {
    next(error);
  }
}

export async function listActivity(req, res, next) {
  try {
    const limit = parseLimit(req.query.limit);
    const activity = await ObservabilityService.getRecentActivity(limit, merchantScope(req));

    return res.status(200).json({
      success: true,
      count: activity.length,
      data: activity,
    });
  } catch (error) {
    next(error);
  }
}

export async function getDecision(req, res, next) {
  try {
    const { id } = req.params;
    // Another merchant's case id reads as "not found" (no existence leak)
    const decision = await getDecisionById(id, merchantScope(req));
    if (!decision) {
      return res.status(404).json({ success: false, message: 'Decision not found' });
    }
    return res.status(200).json({ success: true, data: decision });
  } catch (error) {
    next(error);
  }
}

/**
 * Human-in-the-loop Review: Approve, Modify, or Reject a queued decision
 * Delegates to centralized ReviewService for Policy re-evaluation and safe Execution Gate.
 * Requires reviewer/admin role; the case must belong to the caller's merchant.
 */
export async function reviewDecision(req, res, next) {
  try {
    const { id } = req.params;
    const { reviewAction, modifiedAction, modifiedParams, merchantReasoning } = req.body || {};
    const reviewerId = req.merchant.userId;
    const scope = merchantScope(req);

    if (reviewAction === 'reject') {
      const result = await ReviewService.rejectCase(id, {
        reviewerId,
        reasoning: merchantReasoning || 'Rejected by merchant',
        ...scope,
      });
      return res.status(200).json(result);
    }

    if (reviewAction === 'modify') {
      const result = await ReviewService.modifyCase(id, {
        reviewerId,
        modifiedAction,
        modifiedParams,
        reasoning: merchantReasoning || 'Modified parameters by merchant',
        ...scope,
      });
      return res.status(200).json(result);
    }

    // Default to approve
    const result = await ReviewService.approveCase(id, {
      reviewerId,
      reasoning: merchantReasoning || 'Approved by merchant',
      ...scope,
    });
    return res.status(200).json(result);
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    next(error);
  }
}
