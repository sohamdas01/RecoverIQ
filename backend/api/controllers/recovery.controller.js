import { AuthService } from '../../services/auth/auth.service.js';
import { getValidRecoveryLink, getRecoveryLinkStatus } from '../../db/queries/recovery-links.queries.js';
import {
  createRecoveryOrder,
  verifyRecoveryCheckout,
  getRecoveryPaymentStatus,
} from '../../services/payments/razorpay-payments.service.js';
import { isRazorpayCheckoutAvailable } from '../../services/payments/razorpay.client.js';

/**
 * Validate customer recovery token and retrieve invoice/transaction details
 */
export async function getRecoveryDetails(req, res, next) {
  try {
    const { token } = req.params;

    // 1. Verify cryptographic signature & expiry, then link status in PostgreSQL
    const decoded = AuthService.verifyRecoveryToken(token);
    const linkRecord = decoded ? await getValidRecoveryLink(token) : null;

    if (!linkRecord) {
      // A link to a payment that is already settled should say so, not
      // "expired". Only a token that exactly matches a stored link gets here.
      const known = await getRecoveryLinkStatus(token).catch(() => null);
      if (known?.transactionStatus === 'recovered') {
        return res.status(410).json({
          success: false,
          code: 'ALREADY_PAID',
          merchantName: known.merchantName || null,
          message: 'This payment has already been completed. There is nothing more to pay.',
        });
      }
      return res.status(decoded ? 404 : 401).json({
        success: false,
        message: decoded
          ? 'This payment recovery link has already been used or is no longer valid.'
          : 'This recovery link is invalid or has expired.',
      });
    }

    const { transaction, customer, merchant } = linkRecord;

    return res.status(200).json({
      success: true,
      data: {
        merchantName: merchant?.name || null,
        // Razorpay Checkout (test mode) availability; the key id is only handed out with an order.
        onlinePayment: { provider: 'razorpay', mode: 'test', available: isRazorpayCheckoutAvailable() },
        transactionId: transaction.id,
        amount: parseFloat(transaction.amount),
        currency: transaction.currency,
        customerName: customer.name,
        customerEmail: customer.email,
        paymentMethod: transaction.paymentMethod,
        failureReason: transaction.failureReason,
        status: transaction.status,
        expiresAt: linkRecord.recoveryLink.expiresAt,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/recover/:token/pay
 *
 * Retired. This endpoint used to mark a payment recovered on the browser's word. Payments are now
 * collected through Razorpay Checkout, and only a verified Razorpay webhook marks a transaction
 * recovered. Kept so old clients get a clear answer instead of a silent success.
 */
export async function completeRecoveryPayment(req, res) {
  return res.status(410).json({
    success: false,
    code: 'USE_RAZORPAY_CHECKOUT',
    message: 'This payment endpoint has been retired. Pay through Razorpay Checkout on the recovery page.',
  });
}

function sendPaymentError(err, res, next) {
  if (err?.statusCode && err.statusCode < 500) {
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
  }
  if (err?.statusCode === 503 || err?.statusCode === 502) {
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
  }
  return next(err);
}

/**
 * POST /api/recover/:token/order
 * Creates (or reuses) the Razorpay test order for the link's outstanding amount. The amount comes
 * from PostgreSQL; nothing in the request body is used.
 */
export async function createRecoveryCheckoutOrder(req, res, next) {
  try {
    const order = await createRecoveryOrder(req.params.token);
    return res.status(200).json({ success: true, data: order });
  } catch (err) {
    return sendPaymentError(err, res, next);
  }
}

/**
 * POST /api/recover/:token/verify
 * Verifies the Checkout handler signature. Informational: the page then waits for the webhook.
 */
export async function verifyRecoveryCheckoutPayment(req, res, next) {
  try {
    const result = await verifyRecoveryCheckout(req.params.token, req.body || {});
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendPaymentError(err, res, next);
  }
}

/**
 * GET /api/recover/:token/payment-status
 * 'paid' only after a verified Razorpay webhook has recovered the transaction.
 */
export async function getRecoveryCheckoutStatus(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const result = await getRecoveryPaymentStatus(req.params.token);
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendPaymentError(err, res, next);
  }
}
