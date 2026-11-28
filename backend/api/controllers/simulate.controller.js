import { EventProducerService } from '../../services/ingestion/event-producer.service.js';
import { createSimulatedPurchaseOrder, SIMULATION_PRODUCTS } from '../../services/payments/razorpay-payments.service.js';
import { isRazorpayCheckoutAvailable } from '../../services/payments/razorpay.client.js';

// Optional `Idempotency-Key` header: a retried request with the same key returns the first result
// instead of creating a second payment (durable, PostgreSQL ingestion_events). Without it every
// request is a new, distinct event.
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;

function readIdempotencyKey(req, res) {
  const key = req.get('idempotency-key');
  if (key === undefined) return { ok: true, key: null };
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    res.status(400).json({ success: false, code: 'INVALID_IDEMPOTENCY_KEY', message: 'Idempotency-Key must be 1-200 characters: letters, digits, _ . : -' });
    return { ok: false };
  }
  return { ok: true, key };
}

// 202 when the event is stored durably but Kafka publication is still pending (the outbox relay
// publishes it); 200 when it was published, or when it is a duplicate of an earlier request.
const statusFor = (result) => (result?.status === 'accepted' ? 202 : 200);

function sendIngestionError(res, next, error) {
  if (error?.statusCode === 409 && error.code) {
    return res.status(409).json({ success: false, code: error.code, message: error.message });
  }
  return next(error);
}

export async function simulatePurchaseFailure(req, res, next) {
  try {
    const idem = readIdempotencyKey(req, res);
    if (!idem.ok) return undefined;
    const {
      customerName = 'Priya Sharma',
      customerEmail = 'priya.sharma@example.com',
      amount = 4999.00,
      currency = 'INR',
      paymentMethod = 'card',
      failureReason = 'insufficient_funds',
      attemptCount = 1,
    } = req.body || {};

    const event = {
      merchantId: req.merchant.merchantId, // simulated events belong to the authenticated merchant
      ...(idem.key ? { idempotencyKey: idem.key, strictIdempotencyKey: true } : {}),
      customer: {
        name: customerName,
        email: customerEmail,
      },
      amount: Number(amount),
      currency,
      paymentMethod,
      failureReason,
      attemptCount: Number(attemptCount),
      metadata: { simulated: true, trigger: 'simulate_purchase_page' },
      timestamp: new Date().toISOString(),
    };

    const result = await EventProducerService.ingestAndPublishPaymentFailure(event);

    return res.status(statusFor(result)).json({
      success: true,
      message: result.status === 'accepted'
        ? 'Simulated purchase failure stored; it will be published to Kafka as soon as the broker is reachable'
        : 'Simulated purchase failure published to Kafka queue for event-driven processing',
      data: result,
    });
  } catch (error) {
    return sendIngestionError(res, next, error);
  }
}

export async function simulateBatchFailures(req, res, next) {
  try {
    const idem = readIdempotencyKey(req, res);
    if (!idem.ok) return undefined;
    const scenarios = [
      {
        customerName: 'Aarav Patel',
        customerEmail: 'aarav.patel@techcorp.in',
        amount: 2499.00,
        paymentMethod: 'card',
        failureReason: 'card_expired',
        attemptCount: 1,
      },
      {
        customerName: 'Ananya Iyer',
        customerEmail: 'ananya.iyer@gmail.com',
        amount: 7999.00,
        paymentMethod: 'upi',
        failureReason: 'bank_outage',
        attemptCount: 1,
      },
      {
        customerName: 'Rohan Verma',
        customerEmail: 'rohan.verma@fintech.co',
        amount: 14999.00,
        paymentMethod: 'subscription_mandate',
        failureReason: 'insufficient_funds',
        attemptCount: 3,
      },
      {
        customerName: 'Devika Nair',
        customerEmail: 'devika.nair@startup.io',
        amount: 65000.00,
        paymentMethod: 'card',
        failureReason: 'insufficient_funds',
        attemptCount: 1,
      },
      {
        customerName: 'Unknown User',
        customerEmail: 'flagged_user_99@tempmail.com',
        amount: 99999.00,
        paymentMethod: 'card',
        failureReason: 'high_risk_fraud',
        attemptCount: 1,
      }
    ];

    const results = [];
    for (const [index, item] of scenarios.entries()) {
      const event = {
        merchantId: req.merchant.merchantId,
        // A retried batch with the same Idempotency-Key repeats none of its items.
        ...(idem.key ? { idempotencyKey: `${idem.key}:${index}`, strictIdempotencyKey: true } : {}),
        customer: { name: item.customerName, email: item.customerEmail },
        amount: item.amount,
        currency: 'INR',
        paymentMethod: item.paymentMethod,
        failureReason: item.failureReason,
        attemptCount: item.attemptCount,
        metadata: { simulated: true, trigger: 'batch_generator' },
        timestamp: new Date().toISOString(),
      };
      const resItem = await EventProducerService.ingestAndPublishPaymentFailure(event);
      results.push(resItem);
    }

    const accepted = results.filter((r) => r.status === 'accepted').length;
    return res.status(accepted ? 202 : 200).json({
      success: true,
      processedCount: results.length,
      queuedCount: results.filter((r) => r.status === 'queued').length,
      acceptedPendingPublishCount: accepted,
      duplicateCount: results.filter((r) => r.status === 'duplicate').length,
      data: results,
    });
  } catch (error) {
    return sendIngestionError(res, next, error);
  }
}

/**
 * GET /api/simulate/razorpay/products
 * The simulator's product catalogue. Prices are defined on the server.
 */
export async function listRazorpaySimulationProducts(req, res) {
  return res.status(200).json({
    success: true,
    data: {
      products: SIMULATION_PRODUCTS,
      checkout: { provider: 'razorpay', mode: 'test', available: isRazorpayCheckoutAvailable() },
    },
  });
}

/**
 * POST /api/simulate/razorpay/order  { productId, customerName, customerEmail }
 * Creates a real Razorpay TEST order for a server-priced product. Any amount in the request body is
 * ignored. A failed payment in Checkout then arrives through the verified webhook and enters the
 * normal payment.failed ingestion and recovery pipeline.
 */
export async function createRazorpaySimulationOrder(req, res, next) {
  try {
    const { productId, customerName, customerEmail } = req.body || {};
    const order = await createSimulatedPurchaseOrder({
      merchantId: req.merchant.merchantId,
      productId,
      customerName,
      customerEmail,
    });
    return res.status(200).json({ success: true, data: order });
  } catch (err) {
    if (err?.statusCode && err.statusCode < 600 && err.code) {
      return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    }
    return next(err);
  }
}
