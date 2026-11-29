import { getDashboardSummary } from '../../db/queries/dashboard.queries.js';
import { merchantScope } from '../utils/http.js';

/**
 * GET /api/dashboard/summary
 * Totals over the authenticated merchant's complete dataset. The merchant comes only from the
 * verified token, never from the request.
 */
export async function getSummary(req, res, next) {
  try {
    const data = await getDashboardSummary(merchantScope(req));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
