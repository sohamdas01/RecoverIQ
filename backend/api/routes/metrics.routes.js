/**
 * RecoverIQ Prometheus Metrics Route
 * Phase 6 - Step 2: Metrics, Health Checks & Readiness Probes
 *
 * Exposes Prometheus exposition format text at GET /metrics
 *
 * The metrics are process-wide operational data across every merchant (request, Kafka, recovery,
 * policy, review and DLQ counters), so they are restricted to platform operators, exactly like the
 * cross-tenant DLQ endpoints: an authenticated user with the `platform_admin` role. Health and
 * readiness probes (/health) stay public.
 */

import express from 'express';
import { defaultRegistry } from '../../services/metrics/index.js';
import { requireMerchantAuth, requireRole, ROLE_GROUPS } from '../middleware/auth.middleware.js';

const router = express.Router();

router.get('/', requireMerchantAuth, requireRole(...ROLE_GROUPS.PLATFORM), (req, res) => {
  const reg = req.app?.locals?.metricsRegistry || defaultRegistry;
  res.setHeader('Content-Type', reg.contentType);
  res.send(reg.getMetrics());
});

export default router;
