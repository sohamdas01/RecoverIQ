/**
 * Merchant configuration routes (feature #15: recovery kill switch).
 * POST rather than PUT/PATCH because the API's CORS policy allows only GET and POST.
 */
import { Router } from 'express';
import { requireMerchantAuth, requireRole, ROLE_GROUPS } from '../middleware/auth.middleware.js';
import { getMerchantConfig, setKillSwitch } from '../controllers/merchant-config.controller.js';

const router = Router();

router.use(requireMerchantAuth);

// GET /api/merchant/config
router.get('/', requireRole(...ROLE_GROUPS.READ), getMerchantConfig);

// POST /api/merchant/config/kill-switch  (merchant admins only)
router.post('/kill-switch', requireRole(...ROLE_GROUPS.ADMIN), setKillSwitch);

export default router;
