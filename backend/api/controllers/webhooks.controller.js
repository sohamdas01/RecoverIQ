import crypto from 'crypto';
import { EventProducerService, INGESTION_SOURCES } from '../../services/ingestion/event-producer.service.js';
import { getMerchantById } from '../../db/queries/merchants.queries.js';
import { processRazorpayWebhook, mapRazorpayErrorToFailureReason } from '../../services/payments/razorpay-payments.service.js';
import { platformWebhookSecret, verifyWebhookSignature } from '../../services/payments/razorpay.client.js';

/**
 * Verify Razorpay's `X-Razorpay-Signature` (hex HMAC-SHA256 of the RAW request body)
 * with the merchant's webhook secret, in constant time.
 */
export function verifyRazorpaySignature(rawBody, signature, secret) {
  if (!rawBody || !signature || !secret || typeof signature !== 'string') {
    return false;
  }
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const given = Buffer.from(signature.trim(), 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}

const INVALID_WEBHOOK = { status: 'error', message: 'Invalid webhook signature' };

// Razorpay sends X-Razorpay-Event-Id for de-duplication; fall back to a hash of the exact body.
function deliveryEventId(req) {
  const header = req.get('x-razorpay-event-id');
  if (header && /^[A-Za-z0-9_.:-]{1,128}$/.test(header)) return header;
  return `body_${crypto.createHash('sha256').update(req.rawBody || Buffer.alloc(0)).digest('hex')}`;
}

function respond(res, outcome) {
  if (outcome.httpStatus) {
    // Kafka was unavailable after the state change was saved: a non-2xx makes Razorpay redeliver,
    // and the redelivery re-publishes (the state change itself is never applied twice).
    return res.status(outcome.httpStatus).json({ status: 'error', message: 'Temporarily unable to publish; please retry', result: outcome.result });
  }
  if (outcome.result === 'duplicate') {
    return res.status(200).json({ status: 'ok', processed: false, duplicate: true, result: { status: 'duplicate' } });
  }
  const applied = ['recovered', 'recovered_no_case', 'paid_first_attempt', 'failure_ingested', 'recovery_attempt_failed', 'failure_recorded', 'republished', 'duplicate_payment_needs_refund'];
  if (applied.includes(outcome.result)) {
    return res.status(200).json({ status: 'ok', processed: true, result: { status: outcome.result } });
  }
  return res.status(200).json({ status: 'ignored', message: 'Event not handled', result: { status: outcome.result } });
}

/**
 * POST /api/webhooks/razorpay/:merchantId
 *
 * Each merchant has its own endpoint and its own webhook secret. The signature is verified
 * BEFORE any event is parsed or persisted, and the resulting records are owned by that merchant.
 * Unknown merchants and bad signatures are indistinguishable to the caller.
 *
 * Events for orders RecoverIQ created through Razorpay Checkout (payment.captured, order.paid,
 * payment.failed) are applied only when the order belongs to this merchant. A payment.failed for
 * any other order keeps the original behaviour: it is ingested as a new failed payment.
 */
export async function handleRazorpayWebhook(req, res, next) {
  try {
    const { merchantId } = req.params;
    const signature = req.get('x-razorpay-signature');

    let merchant;
    try {
      merchant = await getMerchantById(merchantId);
    } catch (err) {
      console.error('[Webhook] Merchant lookup failed, rejecting event:', err.message);
      return res.status(503).json({ status: 'error', message: 'Webhook processing unavailable' });
    }

    if (!merchant || !verifyRazorpaySignature(req.rawBody, signature, merchant.webhookSecret)) {
      return res.status(401).json(INVALID_WEBHOOK);
    }

    if (merchant.status !== 'active') {
      return res.status(403).json({ status: 'error', message: 'Merchant account is suspended' });
    }

    const eventBody = req.body;
    console.log('[Webhook] Verified Razorpay webhook event:', eventBody?.event, 'merchant:', merchant.id);

    const outcome = await processRazorpayWebhook({ body: eventBody, eventId: deliveryEventId(req), scopeMerchantId: merchant.id });
    if (!outcome.legacyFailure) return respond(res, outcome);

    // Original behaviour for payments RecoverIQ did not create: ingest as a new failed payment.
    // Ingestion is durably idempotent per (merchant, Razorpay payment id), so it also runs again for a
    // redelivery of an already-recorded delivery: that recovers a payment whose first delivery was
    // recorded but whose ingestion never completed (crash), and is a no-op otherwise.
    const paymentEntity = eventBody.payload?.payment?.entity || {};

    const failedEvent = {
      merchantId: merchant.id,
      source: INGESTION_SOURCES.RAZORPAY_WEBHOOK,
      eventId: eventBody.id || `evt_${Date.now()}`,
      customer: {
        name: paymentEntity.notes?.customer_name || 'Customer',
        email: paymentEntity.email || 'customer@example.com',
        phone: paymentEntity.contact,
      },
      amount: (paymentEntity.amount || 0) / 100, // Convert paise to rupees
      currency: paymentEntity.currency || 'INR',
      paymentMethod: paymentEntity.method || 'card',
      failureReason: mapRazorpayErrorToFailureReason(paymentEntity.error_code, paymentEntity.error_reason),
      attemptCount: 1,
      metadata: {
        razorpayPaymentId: paymentEntity.id,
        razorpayOrderId: paymentEntity.order_id,
        rawError: paymentEntity.error_description,
      },
      idempotencyKey: paymentEntity.id || eventBody.id,
      timestamp: new Date().toISOString(),
    };

    const result = await EventProducerService.ingestAndPublishPaymentFailure(failedEvent);
    // A repeated delivery keeps its original response shape.
    if (outcome.result === 'duplicate' && result.isDuplicate) return respond(res, outcome);
    // 'queued' = published; 'accepted' = stored durably, published by the outbox relay. Both are 2xx:
    // the payment is safe, so Razorpay need not redeliver.
    return res.status(200).json({ status: 'ok', processed: true, queued: result.status === 'queued', result });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/webhooks/razorpay-checkout
 *
 * Webhook for the platform's own Razorpay TEST account (the one whose keys create Checkout
 * orders), verified with RAZORPAY_WEBHOOK_SECRET over the raw body. It acts only on orders
 * RecoverIQ created; the owning merchant comes from our order record, never from the request.
 * Payments it does not know are ignored, so nothing can be attributed to a merchant from here.
 */
export async function handleRazorpayCheckoutWebhook(req, res, next) {
  try {
    const secret = platformWebhookSecret();
    if (!secret || !verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), secret)) {
      return res.status(401).json(INVALID_WEBHOOK);
    }
    const outcome = await processRazorpayWebhook({ body: req.body, eventId: deliveryEventId(req), scopeMerchantId: null });
    return respond(res, outcome);
  } catch (error) {
    next(error);
  }
}
