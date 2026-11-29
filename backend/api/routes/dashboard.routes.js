import { Router } from 'express';
import { requireMerchantAuth, requireRole, ROLE_GROUPS } from '../middleware/auth.middleware.js';
import { getSummary } from '../controllers/dashboard.controller.js';

const router = Router();

// Merchant-authenticated and tenant-scoped, like every dashboard data endpoint.
router.use(requireMerchantAuth);

// GET /api/dashboard/summary
router.get('/summary', requireRole(...ROLE_GROUPS.READ), getSummary);

export default router;
