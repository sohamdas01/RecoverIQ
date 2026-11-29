import { Router } from 'express';
import { handleRazorpayWebhook, handleRazorpayCheckoutWebhook } from '../controllers/webhooks.controller.js';

const router = Router();

// Platform test-mode account (Razorpay Checkout orders created by RecoverIQ), verified with
// RAZORPAY_WEBHOOK_SECRET. Acts only on RecoverIQ's own orders. Registered before the
// per-merchant route; it is a different path, so there is still no unscoped `/razorpay` endpoint.
router.post('/razorpay-checkout', handleRazorpayCheckoutWebhook);

// Per-merchant endpoint: the signature is verified with that merchant's webhook secret.
router.post('/razorpay/:merchantId', handleRazorpayWebhook);

export default router;
