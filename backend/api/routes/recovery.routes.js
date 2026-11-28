import { Router } from 'express';
import {
  getRecoveryDetails,
  completeRecoveryPayment,
  createRecoveryCheckoutOrder,
  verifyRecoveryCheckoutPayment,
  getRecoveryCheckoutStatus,
} from '../controllers/recovery.controller.js';

const router = Router();

router.get('/:token', getRecoveryDetails);

// Razorpay Checkout (test mode). Only a verified webhook marks the payment recovered.
router.post('/:token/order', createRecoveryCheckoutOrder);
router.post('/:token/verify', verifyRecoveryCheckoutPayment);
router.get('/:token/payment-status', getRecoveryCheckoutStatus);

// Retired fake completion endpoint: answers 410 and changes nothing.
router.post('/:token/pay', completeRecoveryPayment);

export default router;
