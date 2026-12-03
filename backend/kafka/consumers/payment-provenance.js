/**
 * Payment provenance for 'recovered' outcomes (P0 payment safety).
 *
 * A payment counts as recovered only when a signature-verified Razorpay webhook confirmed it:
 * services/payments/razorpay-payments.service.js (applySuccess) is the only code that sets a
 * razorpay_orders row to 'paid' and stores the payment that paid it, in the same database transaction
 * that records the webhook delivery (razorpay_webhook_events) and settles the payment.
 *
 * The outcome consumer therefore never trusts a Kafka 'recovered' outcome on its own. Before applying
 * one, it re-reads that persisted provenance inside its reconciliation transaction (order row locked
 * FOR SHARE, payment and case rows FOR UPDATE) and applies the outcome only if every check passes.
 * Kafka payload fields are used solely to find the order and are then compared against the database;
 * none of them is taken as proof. A pre-fix fake outcome, or a DLQ replay of one, has no paid order
 * behind it and is rejected.
 */
import { sql } from 'drizzle-orm';

export const PROVENANCE_FAILURE_TYPE = 'payment_provenance_rejected';
export const PROVENANCE_ERROR_CODE = 'PAYMENT_PROVENANCE_REJECTED';

// Webhook events that can mark an order paid (razorpay-payments.service.js SUCCESS_EVENTS).
const VERIFIED_SUCCESS_EVENTS = ['payment.captured', 'order.paid'];

const toPaise = (amount) => Math.round(Number(amount) * 100);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const rowsOf = (result) => result?.rows || result || [];

/** The payment references a recovered outcome claims (untrusted: only used to look the order up). */
export function claimedPaymentReference(event) {
  const details = event?.details || {};
  return {
    razorpayOrderId: nonEmpty(details.razorpayOrderId) ? details.razorpayOrderId : null,
    razorpayPaymentId: nonEmpty(details.razorpayPaymentId) ? details.razorpayPaymentId : null,
  };
}

/**
 * Locks and loads the persisted order (FOR SHARE: its status and payment cannot change until this
 * transaction ends). Called BEFORE the payment row is locked, matching the webhook's lock order
 * (order, then payment), so the two can never deadlock.
 */
export async function lockClaimedOrder(executor, event) {
  const { razorpayOrderId } = claimedPaymentReference(event);
  if (!razorpayOrderId) return null;
  const result = await executor.execute(sql`
    SELECT id, razorpay_order_id, merchant_id, transaction_id, decision_id, purpose, amount, currency,
           status, razorpay_payment_id, paid_at
      FROM razorpay_orders
     WHERE razorpay_order_id = ${razorpayOrderId}
       FOR SHARE`);
  return rowsOf(result)[0] || null;
}

/** Verified webhook deliveries recorded for exactly this order and payment. */
export async function loadVerifiedWebhookDeliveries(executor, order) {
  if (!order?.razorpay_order_id || !order?.razorpay_payment_id) return [];
  const result = await executor.execute(sql`
    SELECT event_id, event, merchant_id, result
      FROM razorpay_webhook_events
     WHERE razorpay_order_id = ${order.razorpay_order_id}
       AND razorpay_payment_id = ${order.razorpay_payment_id}`);
  return rowsOf(result);
}

/**
 * Pure check of a recovered outcome against the persisted, row-locked state.
 *
 * @param {Object} p
 * @param {Object} p.event        the validated outcome event
 * @param {Object} p.transaction  locked transactions row (drizzle shape)
 * @param {Object} p.decision     locked decisions row (drizzle shape)
 * @param {Object|null} p.order   locked razorpay_orders row (snake_case) or null
 * @param {Object[]} p.webhookDeliveries razorpay_webhook_events rows for the order's payment
 * @returns {{ verified: boolean, failedChecks: string[], reason: string, provenance: Object|null }}
 */
export function evaluateRecoveredProvenance({ event, transaction, decision, order, webhookDeliveries = [] }) {
  const failed = [];
  const claimed = claimedPaymentReference(event);
  const details = event?.details || {};

  if (!claimed.razorpayOrderId || !claimed.razorpayPaymentId) failed.push('payment_reference_missing');
  if (decision && decision.transactionId !== event.transactionId) failed.push('case_transaction_mismatch');

  if (!order) {
    if (claimed.razorpayOrderId) failed.push('order_not_found');
  } else {
    if (order.status !== 'paid' || !order.paid_at) failed.push('order_not_paid');
    if (order.transaction_id !== event.transactionId) failed.push('order_transaction_mismatch');
    if (order.decision_id && order.decision_id !== event.caseId) failed.push('order_case_mismatch');
    if (!order.razorpay_payment_id || order.razorpay_payment_id !== claimed.razorpayPaymentId) failed.push('payment_id_mismatch');
    if (!transaction || order.merchant_id !== transaction.merchantId) failed.push('merchant_mismatch');

    const orderAmount = Number(order.amount);
    const amountOk = transaction
      && toPaise(transaction.amount) === orderAmount
      && typeof event.recoveredAmount === 'number' && toPaise(event.recoveredAmount) === orderAmount
      && (details.amount === undefined || toPaise(details.amount) === orderAmount);
    if (!amountOk) failed.push('amount_mismatch');

    const currencyOk = transaction
      && transaction.currency === order.currency
      && event.currency === order.currency
      && (details.currency === undefined || details.currency === order.currency);
    if (!currencyOk) failed.push('currency_mismatch');

    const verifiedDelivery = webhookDeliveries.find((w) => VERIFIED_SUCCESS_EVENTS.includes(w.event)
      && (w.merchant_id == null || w.merchant_id === order.merchant_id));
    if (!verifiedDelivery) failed.push('no_verified_webhook');
  }

  const verified = failed.length === 0;
  return {
    verified,
    failedChecks: failed,
    reason: verified
      ? 'Recovered outcome matches a paid Razorpay order confirmed by a verified webhook.'
      : `Recovered outcome rejected: no matching verified Razorpay payment (${failed.join(', ')}). The payment was not marked recovered.`,
    provenance: verified
      ? { razorpayOrderId: order.razorpay_order_id, razorpayPaymentId: order.razorpay_payment_id, amountMinor: Number(order.amount), currency: order.currency, merchantId: order.merchant_id }
      : null,
  };
}

/** Thrown inside the reconciliation transaction so every write in it rolls back. Never retried. */
export class PaymentProvenanceError extends Error {
  constructor(evaluation, claimed) {
    super(evaluation.reason);
    this.name = 'PaymentProvenanceError';
    this.code = PROVENANCE_ERROR_CODE;
    this.failureType = PROVENANCE_FAILURE_TYPE;
    this.isPermanent = true;
    this.isTransient = false;
    this.failedChecks = evaluation.failedChecks;
    this.claimed = claimed;
  }
}
