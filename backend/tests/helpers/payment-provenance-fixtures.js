/**
 * Test fixture: genuine, database-backed payment provenance for a 'recovered' outcome.
 *
 * The outcome consumer applies a recovered outcome only when it matches a paid Razorpay order
 * confirmed by a verified webhook (kafka/consumers/payment-provenance.js). This seeds exactly the rows
 * a signature-verified webhook writes in razorpay-payments.service.js (applySuccess): the order set
 * to 'paid' with the payment that paid it, and the webhook delivery record. Nothing is mocked and the
 * guard is not bypassed: the consumer still verifies every field against these rows.
 *
 * Test ids use 'order_test' / 'pay_test' prefixes (never real Razorpay identifiers).
 */
import crypto from 'crypto';
import { pool } from '../../db/index.js';

const toPaise = (amount) => Math.round(Number(amount) * 100);

/**
 * Seeds (once per payment, then reused) the paid order + verified webhook delivery for a transaction.
 * @param {string} transactionId
 * @param {{ caseId?: string|null, event?: string }} [options] caseId pins the order to one case
 * @returns {Promise<{ order: Object, webhookEventId: string, details: Object, recoveredAmount: number, currency: string }>}
 */
export function seedVerifiedPayment(transactionId, options = {}) {
  // Concurrent deliveries for one payment share one seeding, so a payment gets one paid order.
  if (!inflight.has(transactionId)) {
    inflight.set(transactionId, seed(transactionId, options).catch((err) => { inflight.delete(transactionId); throw err; }));
  }
  return inflight.get(transactionId);
}
const inflight = new Map();

async function seed(transactionId, { caseId = null, event = 'payment.captured' } = {}) {
  const { rows: [tx] } = await pool.query('SELECT id, merchant_id, amount, currency FROM transactions WHERE id = $1', [transactionId]);
  if (!tx) throw new Error(`seedVerifiedPayment: transaction ${transactionId} not found`);

  let order = (await pool.query(
    "SELECT * FROM razorpay_orders WHERE transaction_id = $1 AND status = 'paid' ORDER BY created_at LIMIT 1", [transactionId]
  )).rows[0];
  let webhookEventId;
  if (order) {
    webhookEventId = (await pool.query(
      'SELECT event_id FROM razorpay_webhook_events WHERE razorpay_order_id = $1 AND razorpay_payment_id = $2 LIMIT 1',
      [order.razorpay_order_id, order.razorpay_payment_id]
    )).rows[0]?.event_id;
  } else {
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    order = (await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, decision_id, purpose, amount, currency, status, razorpay_payment_id, paid_at)
       VALUES ($1, $2, $3, $4, $5, 'recovery', $6, $7, 'paid', $8, now())
       RETURNING *`,
      [crypto.randomUUID(), `order_test${suffix}`, tx.merchant_id, tx.id, caseId, toPaise(tx.amount), tx.currency, `pay_test${suffix}`]
    )).rows[0];
    webhookEventId = `platform:evt_test${suffix}`;
    await pool.query(
      `INSERT INTO razorpay_webhook_events (event_id, event, merchant_id, razorpay_order_id, razorpay_payment_id, result)
       VALUES ($1, $2, NULL, $3, $4, 'recovered')`,
      [webhookEventId, event, order.razorpay_order_id, order.razorpay_payment_id]
    );
  }

  return {
    order,
    webhookEventId,
    recoveredAmount: Number(order.amount) / 100,
    currency: order.currency,
    details: {
      source: 'razorpay_webhook',
      webhookEvent: event,
      webhookEventId,
      razorpayOrderId: order.razorpay_order_id,
      razorpayPaymentId: order.razorpay_payment_id,
      amount: Number(order.amount) / 100,
      currency: order.currency,
    },
  };
}

/**
 * The outcome payload with the verified payment's references, amount and currency (as the webhook
 * publishes it). The order is tied to the payload's case, as createRecoveryOrder ties a recovery
 * order to its case (razorpay_orders.decision_id); pass { caseId: null } for an order with none.
 */
export async function withVerifiedPayment(payload, options = {}) {
  const p = await seedVerifiedPayment(payload.transactionId, { caseId: payload.caseId ?? null, ...options });
  return {
    ...payload,
    recoveredAmount: p.recoveredAmount,
    currency: p.currency,
    details: { ...(payload.details || {}), ...p.details },
  };
}

/** Adds verified-payment provenance to a recovered outcome; any other outcome is returned unchanged. */
export async function withProvenanceIfRecovered(payload, options) {
  const recovered = payload?.outcome === 'recovered' || payload?.eventType === 'recovery.completed';
  return recovered ? withVerifiedPayment(payload, options) : payload;
}
