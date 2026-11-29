/**
 * Razorpay test-mode payments (features #2 and #23).
 *
 *  - Simulated purchases: a real Razorpay test order for a server-side product price. A failed
 *    checkout payment reaches the normal payment.failed ingestion -> recovery pipeline.
 *  - Customer recovery: /recover/[token] pays the transaction's outstanding amount through
 *    Razorpay Checkout.
 *  - Success loop: ONLY a signature-verified webhook (payment.captured / order.paid) can mark an
 *    order paid and a transaction recovered. The browser's Checkout callback is verified and
 *    recorded, but never recovers anything on its own.
 *
 * Every state change happens in one PostgreSQL transaction with row locks. Webhook deliveries are
 * de-duplicated by event id; a payment can be applied once; amounts, currencies and the
 * order -> transaction mapping are checked against our own records.
 */
import crypto from 'crypto';
import { pool } from '../../db/index.js';
import { findOrCreateCustomer } from '../../db/queries/customers.queries.js';
import { createTransaction } from '../../db/queries/transactions.queries.js';
import { getMerchantById } from '../../db/queries/merchants.queries.js';
import { AuthService } from '../auth/auth.service.js';
import { EventProducerService, buildFailureEventForTransaction } from '../ingestion/event-producer.service.js';
import { OUTBOX_KINDS, enqueueOutbox, markOutboxPublished, topicForKind } from '../../kafka/outbox.js';
import { publishOutcomeEvent } from '../../kafka/producer.js';
import { EVENT_TYPES, OUTCOME_TYPES, PAYMENT_METHODS } from '../../kafka/schemas/events.schema.js';
import { logger } from '../logger/index.js';
import { createRazorpayOrder, publicKeyId, verifyCheckoutSignature, RazorpayError } from './razorpay.client.js';

const payLogger = logger.withComponent('razorpay_payments');

// Simulator catalogue: prices live on the server, so the browser only picks a product.
export const SIMULATION_PRODUCTS = Object.freeze([
  { id: 'starter_monthly', name: 'Starter plan (monthly)', amount: 499, currency: 'INR' },
  { id: 'pro_monthly', name: 'Pro plan (monthly)', amount: 2999, currency: 'INR' },
  { id: 'annual_plan', name: 'Annual plan', amount: 24999, currency: 'INR' },
  { id: 'enterprise_onboarding', name: 'Enterprise onboarding (needs approval)', amount: 75000, currency: 'INR' },
]);

const SUCCESS_EVENTS = new Set(['payment.captured', 'order.paid']);
const OPEN_TX_STATUSES = new Set(['failed', 'escalated', 'pending']);

class PaymentError extends Error {
  constructor(message, statusCode = 400, code = 'PAYMENT_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

// Kafka publishers are swappable for tests.
let outcomePublisher = publishOutcomeEvent;
let failurePublisher = (args) => EventProducerService.publishFailureForExistingTransaction(args);
export function __setPublishersForTests({ outcome, failure } = {}) {
  outcomePublisher = outcome || publishOutcomeEvent;
  failurePublisher = failure || ((args) => EventProducerService.publishFailureForExistingTransaction(args));
}

/** A UUID derived from a stable key, so re-publishing the same fact is de-duplicated downstream. */
export function stableUuid(key) {
  const h = crypto.createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const toPaise = (amount) => Math.round(Number(amount) * 100);
const receiptFor = (transactionId) => `riq_${transactionId}`.slice(0, 40); // Razorpay receipt max 40 chars

function mapPaymentMethod(method) {
  if (PAYMENT_METHODS.includes(method)) return method;
  return 'card';
}

export function mapRazorpayErrorToFailureReason(errorCode, errorReason) {
  const code = (errorCode || '').toLowerCase();
  const reason = (errorReason || '').toLowerCase();
  if (code.includes('insufficient') || reason.includes('insufficient')) return 'insufficient_funds';
  if (code.includes('expired') || reason.includes('expired')) return 'card_expired';
  if (code.includes('bank') || code.includes('outage') || reason.includes('downtime') || reason.includes('bank')) return 'bank_outage';
  if (code.includes('timeout') || reason.includes('timeout')) return 'network_timeout';
  if (code.includes('fraud') || reason.includes('risk')) return 'high_risk_fraud';
  return 'authentication_failed';
}

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function checkoutPayload(order, row, { merchantName, description, prefill }) {
  return {
    keyId: publicKeyId(), // public by design; the secret never leaves the server
    orderId: order.id,
    amount: row.amount,
    currency: row.currency,
    name: merchantName || 'RecoverIQ',
    description,
    prefill,
    mode: 'test',
  };
}

// ---------------------------------------------------------------------------
// Simulated purchase (feature #2)
// ---------------------------------------------------------------------------

export async function createSimulatedPurchaseOrder({ merchantId, productId, customerName, customerEmail }) {
  const product = SIMULATION_PRODUCTS.find((p) => p.id === productId);
  if (!product) throw new PaymentError(`Unknown product '${productId}'`, 400, 'UNKNOWN_PRODUCT');
  const email = String(customerEmail || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new PaymentError('A valid customer email is required', 400, 'INVALID_EMAIL');
  publicKeyId(); // fail fast (503) before writing anything when Razorpay is not configured

  const merchant = await getMerchantById(merchantId);
  const customer = await findOrCreateCustomer({ merchantId, name: String(customerName || 'Customer').slice(0, 120), email });
  // The purchase exists before checkout so the order can be tied to it. It becomes 'failed' only
  // when Razorpay reports a failed payment through a verified webhook.
  const transaction = await createTransaction({
    merchantId,
    customerId: customer.id,
    amount: product.amount,
    currency: product.currency,
    paymentMethod: 'card',
    status: 'pending',
    failureReason: 'pending_checkout',
    attemptCount: 1,
    metadata: { simulated: true, trigger: 'razorpay_test_checkout', productId: product.id },
  });

  const amount = toPaise(transaction.amount);
  let order;
  try {
    order = await createRazorpayOrder({
      amount,
      currency: transaction.currency,
      receipt: receiptFor(transaction.id),
      notes: { recoveriq_transaction_id: transaction.id, recoveriq_merchant_id: merchantId, recoveriq_purpose: 'simulated_purchase' },
    });
  } catch (err) {
    await pool.query(
      "UPDATE transactions SET status = 'abandoned', metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb, updated_at = now() WHERE id = $1",
      [transaction.id, JSON.stringify({ orderCreationFailed: err.message })]
    ).catch(() => {});
    throw err;
  }

  const { rows } = await pool.query(
    `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, purpose, amount, currency)
     VALUES ($1, $2, $3, $4, 'simulated_purchase', $5, $6) RETURNING *`,
    [crypto.randomUUID(), order.id, merchantId, transaction.id, amount, transaction.currency]
  );
  return {
    ...checkoutPayload(order, rows[0], {
      merchantName: merchant?.name,
      description: `${product.name} (test mode)`,
      prefill: { name: customer.name, email: customer.email },
    }),
    transactionId: transaction.id,
    product,
  };
}

// ---------------------------------------------------------------------------
// Customer recovery checkout (feature #23)
// ---------------------------------------------------------------------------

/** Validates the signed token and returns the link row it names (no lock). */
function decodeToken(token) {
  const decoded = AuthService.verifyRecoveryToken(token);
  if (!decoded) throw new PaymentError('This recovery link is invalid or has expired.', 401, 'INVALID_TOKEN');
  return decoded;
}

/**
 * Creates (or reuses) the Razorpay order that pays a recovery link's outstanding amount.
 * Serialised per link with a row lock, so concurrent clicks share one open order.
 */
export async function createRecoveryOrder(token) {
  const decoded = decodeToken(token);
  publicKeyId(); // 503 before locking anything when Razorpay is not configured

  return withTx(async (client) => {
    const { rows: links } = await client.query(
      `SELECT l.id AS link_id, l.used_at, l.expires_at, l.transaction_id,
              t.amount, t.currency, t.status AS tx_status, t.merchant_id,
              c.name AS customer_name, c.email AS customer_email, m.name AS merchant_name, m.status AS merchant_status
         FROM recovery_links l
         JOIN transactions t ON t.id = l.transaction_id
         JOIN customers c ON c.id = t.customer_id
         JOIN merchants m ON m.id = t.merchant_id
        WHERE l.token = $1
        FOR UPDATE OF l`,
      [token]
    );
    const link = links[0];
    if (!link) throw new PaymentError('This recovery link is invalid or has expired.', 401, 'INVALID_TOKEN');
    if (decoded.transactionId && decoded.transactionId !== link.transaction_id) {
      throw new PaymentError('This recovery link is invalid.', 401, 'TOKEN_MAPPING_MISMATCH');
    }
    if (link.tx_status === 'recovered') throw new PaymentError('This payment has already been completed.', 409, 'ALREADY_PAID');
    if (link.used_at) throw new PaymentError('This payment recovery link has already been used.', 410, 'LINK_USED');
    if (new Date(link.expires_at) <= new Date()) throw new PaymentError('This recovery link has expired.', 410, 'LINK_EXPIRED');
    if (!OPEN_TX_STATUSES.has(link.tx_status)) throw new PaymentError('This payment can no longer be collected.', 409, 'NOT_PAYABLE');
    if (link.merchant_status !== 'active') throw new PaymentError('This merchant is not accepting payments.', 409, 'MERCHANT_INACTIVE');

    const amount = toPaise(link.amount);
    const prefill = { name: link.customer_name, email: link.customer_email };
    const description = 'Complete your payment (test mode)';

    // Reuse the link's open order when the amount still matches.
    const { rows: open } = await client.query(
      "SELECT * FROM razorpay_orders WHERE recovery_link_id = $1 AND status = 'created' ORDER BY created_at DESC LIMIT 1",
      [link.link_id]
    );
    if (open[0] && open[0].amount === amount && open[0].currency === link.currency) {
      return { ...checkoutPayload({ id: open[0].razorpay_order_id }, open[0], { merchantName: link.merchant_name, description, prefill }), reused: true };
    }

    const { rows: decisions } = await client.query(
      `SELECT id FROM decisions WHERE transaction_id = $1
        ORDER BY (COALESCE(final_action, recommended_action) = 'send_recovery_message') DESC, created_at DESC LIMIT 1`,
      [link.transaction_id]
    );
    const order = await createRazorpayOrder({
      amount,
      currency: link.currency,
      receipt: receiptFor(link.transaction_id),
      notes: { recoveriq_transaction_id: link.transaction_id, recoveriq_merchant_id: link.merchant_id, recoveriq_purpose: 'recovery' },
    });
    const { rows } = await client.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, decision_id, recovery_link_id, purpose, amount, currency)
       VALUES ($1, $2, $3, $4, $5, $6, 'recovery', $7, $8) RETURNING *`,
      [crypto.randomUUID(), order.id, link.merchant_id, link.transaction_id, decisions[0]?.id || null, link.link_id, amount, link.currency]
    );
    return { ...checkoutPayload(order, rows[0], { merchantName: link.merchant_name, description, prefill }), reused: false };
  });
}

/**
 * Records that the browser's Checkout callback carried a valid signature. Informational only: the
 * payment is confirmed (and the transaction recovered) solely by a verified webhook.
 */
export async function verifyRecoveryCheckout(token, { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = {}) {
  decodeToken(token);
  const { rows } = await pool.query(
    `SELECT o.*, t.status AS tx_status FROM razorpay_orders o
       JOIN recovery_links l ON l.id = o.recovery_link_id
       JOIN transactions t ON t.id = o.transaction_id
      WHERE l.token = $1 AND o.razorpay_order_id = $2`,
    [token, orderId || '']
  );
  const order = rows[0];
  if (!order) throw new PaymentError('This payment does not belong to this recovery link.', 400, 'ORDER_MISMATCH');
  if (!verifyCheckoutSignature({ orderId, paymentId, signature })) {
    throw new PaymentError('Payment signature could not be verified.', 400, 'INVALID_SIGNATURE');
  }
  await pool.query('UPDATE razorpay_orders SET checkout_verified_at = COALESCE(checkout_verified_at, now()), updated_at = now() WHERE id = $1', [order.id]);
  return { status: order.status === 'paid' || order.tx_status === 'recovered' ? 'paid' : 'confirming' };
}

/** What the customer page shows while waiting for Razorpay's webhook. */
export async function getRecoveryPaymentStatus(token) {
  decodeToken(token);
  const { rows } = await pool.query(
    `SELECT t.status AS tx_status, t.amount, t.currency, t.id AS transaction_id,
            (SELECT o.status FROM razorpay_orders o WHERE o.recovery_link_id = l.id ORDER BY o.created_at DESC LIMIT 1) AS order_status,
            (SELECT o.checkout_verified_at FROM razorpay_orders o WHERE o.recovery_link_id = l.id ORDER BY o.created_at DESC LIMIT 1) AS checkout_verified_at
       FROM recovery_links l JOIN transactions t ON t.id = l.transaction_id
      WHERE l.token = $1`,
    [token]
  );
  const row = rows[0];
  if (!row) throw new PaymentError('This recovery link is invalid or has expired.', 401, 'INVALID_TOKEN');
  const paid = row.tx_status === 'recovered' && row.order_status === 'paid';
  return {
    status: paid ? 'paid' : row.checkout_verified_at ? 'confirming' : 'open',
    amount: Number(row.amount),
    currency: row.currency,
    transactionId: paid ? row.transaction_id : undefined,
  };
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/**
 * Applies one signature-verified Razorpay webhook delivery.
 * @param {Object} p
 * @param {Object} p.body            parsed JSON body
 * @param {string} p.eventId         X-Razorpay-Event-Id, or a hash of the raw body
 * @param {string|null} p.scopeMerchantId  set for the per-merchant endpoint: only that merchant's orders apply
 * @returns {Promise<{ result: string, httpStatus?: number, legacyFailure?: boolean }>}
 */
export async function processRazorpayWebhook({ body, eventId, scopeMerchantId = null }) {
  const event = body?.event;
  const payment = body?.payload?.payment?.entity || null;
  const orderEntity = body?.payload?.order?.entity || null;
  const razorpayOrderId = payment?.order_id || orderEntity?.id || null;
  // The same Razorpay event can be delivered to several endpoints (platform + per-merchant URLs);
  // each endpoint de-duplicates its own deliveries.
  eventId = `${scopeMerchantId || 'platform'}:${eventId}`;

  // 1. Event-level idempotency + all state changes in one transaction. Any Kafka message the change
  //    produces is written to the outbox in that same transaction (migration 0007), so a crash after
  //    commit can never lose it: the inline publish below is the fast path, the outbox relay the backstop.
  const outcome = await withTx(async (client) => {
    const decided = await decideWebhook(client);
    await queueMessagesInTransaction(client, decided, { eventId, scopeMerchantId });
    return decided;
  });

  async function decideWebhook(client) {
    const ins = await client.query(
      `INSERT INTO razorpay_webhook_events (event_id, event, merchant_id, razorpay_order_id, razorpay_payment_id, result)
       VALUES ($1, $2, $3, $4, $5, 'processing')
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, String(event || 'unknown'), scopeMerchantId, razorpayOrderId, payment?.id || null]
    );
    if (!ins.rows[0]) {
      const { rows } = await client.query('SELECT result FROM razorpay_webhook_events WHERE event_id = $1 FOR UPDATE', [eventId]);
      const prior = rows[0]?.result || '';
      // A redelivery after a failed Kafka publish retries just the publish; anything else is a duplicate.
      if (prior.startsWith('publish_failed:')) return { result: 'retry_publish', retry: prior.slice('publish_failed:'.length) };
      // A payment.failed this endpoint hands to the (durably idempotent) ingestion path: let the caller
      // run it again, so a crash between this record and the ingestion can never lose the payment.
      if (LEGACY_RESULTS.has(prior) && event === 'payment.failed' && scopeMerchantId) return { result: 'duplicate', legacyFailure: true };
      return { result: 'duplicate' };
    }

    if (!razorpayOrderId) {
      return { result: 'no_order', legacyFailure: event === 'payment.failed' && Boolean(scopeMerchantId) };
    }
    const { rows: orders } = await client.query('SELECT * FROM razorpay_orders WHERE razorpay_order_id = $1 FOR UPDATE', [razorpayOrderId]);
    const order = orders[0];
    if (!order) {
      // Not an order RecoverIQ created. The per-merchant endpoint keeps its original payment.failed behaviour.
      return { result: 'unknown_order', legacyFailure: event === 'payment.failed' && Boolean(scopeMerchantId) };
    }
    if (scopeMerchantId && order.merchant_id !== scopeMerchantId) return { result: 'ignored_merchant_mismatch' };

    const notedTx = payment?.notes?.recoveriq_transaction_id || orderEntity?.notes?.recoveriq_transaction_id;
    if (notedTx && notedTx !== order.transaction_id) {
      await client.query("UPDATE razorpay_orders SET last_error = $2, updated_at = now() WHERE id = $1", [order.id, `Webhook ${eventId}: notes name transaction ${notedTx}, order maps to ${order.transaction_id}`]);
      return { result: 'mapping_mismatch' };
    }

    if (SUCCESS_EVENTS.has(event)) return applySuccess(client, { event, eventId, order, payment, orderEntity });
    if (event === 'payment.failed') return applyFailure(client, { eventId, order, payment });
    return { result: 'ignored_event' };
  }

  // 2. After commit: publish to Kafka. On failure the delivery is marked so Razorpay's retry republishes.
  try {
    if (outcome.result === 'retry_publish') {
      await republish(outcome.retry, razorpayOrderId, payment);
      await markEvent(eventId, 'processed');
      return { result: 'republished' };
    }
    if (outcome.publishOutcome) {
      await outcomePublisher(outcome.publishOutcome);
      await pool.query('UPDATE razorpay_orders SET outcome_published = true, updated_at = now() WHERE razorpay_order_id = $1', [razorpayOrderId]);
      if (outcome.outbox?.outcome) await markOutboxPublished(outcome.outbox.outcome).catch(() => {});
    }
    if (outcome.publishFailure) {
      await failurePublisher(outcome.publishFailure);
      if (outcome.outbox?.failure) await markOutboxPublished(outcome.outbox.failure).catch(() => {});
    }
    if (outcome.result !== 'duplicate') await markEvent(eventId, outcome.result);
  } catch (err) {
    const kind = outcome.publishOutcome || outcome.retry === 'outcome' ? 'outcome' : 'payment_event';
    payLogger.error('razorpay_webhook_publish_failed', { eventId, kind, error: err.message });
    await markEvent(eventId, `publish_failed:${kind}`).catch(() => {});
    if (outcome.publishOutcome) {
      await pool.query('UPDATE razorpay_orders SET outcome_published = false, updated_at = now() WHERE razorpay_order_id = $1', [razorpayOrderId]).catch(() => {});
    }
    return { result: `publish_failed:${kind}`, httpStatus: 503 };
  }
  return { result: outcome.result, legacyFailure: outcome.legacyFailure };
}

// Results that hand a per-merchant payment.failed to the ingestion path (EventProducerService).
const LEGACY_RESULTS = new Set(['no_order', 'unknown_order']);

/**
 * Inside the webhook's transaction: record the Kafka messages the change produces in the outbox, and
 * record a hand-off to the ingestion path, so neither depends on the process surviving the commit.
 */
async function queueMessagesInTransaction(client, decided, { eventId, scopeMerchantId }) {
  if (decided.legacyFailure && decided.result !== 'duplicate') {
    await client.query('UPDATE razorpay_webhook_events SET result = $2 WHERE event_id = $1', [eventId, decided.result]);
  }
  const outbox = {};
  if (decided.publishOutcome) {
    outbox.outcome = await enqueueOutbox({
      kind: OUTBOX_KINDS.OUTCOME_EVENT,
      payload: decided.publishOutcome,
      source: 'razorpay_webhook',
      merchantId: scopeMerchantId,
      transactionId: decided.publishOutcome.transactionId,
    }, client);
  }
  if (decided.publishFailure) {
    const payload = buildFailureEventForTransaction(decided.publishFailure.transaction, { eventId: decided.publishFailure.eventId });
    outbox.failure = await enqueueOutbox({
      kind: OUTBOX_KINDS.PAYMENT_EVENT,
      payload,
      source: 'razorpay_webhook',
      merchantId: scopeMerchantId,
      transactionId: payload.transactionId,
    }, client);
  }
  if (outbox.outcome || outbox.failure) decided.outbox = outbox;
}

async function markEvent(eventId, result) {
  await pool.query('UPDATE razorpay_webhook_events SET result = $2 WHERE event_id = $1', [eventId, result]);
}

async function applySuccess(client, { event, eventId, order, payment, orderEntity }) {
  if (!payment?.id) return { result: 'ignored_no_payment' };
  if (event === 'payment.captured' && payment.status !== 'captured') return { result: 'ignored_not_captured' };
  if (event === 'order.paid' && (orderEntity?.status !== 'paid' || payment.status !== 'captured')) return { result: 'ignored_not_paid' };

  // Out-of-order / duplicate: the order is already settled.
  if (order.status === 'paid' || order.status === 'paid_duplicate') {
    return { result: order.razorpay_payment_id === payment.id ? 'already_applied' : 'ignored_already_paid' };
  }

  // Amount and currency must be exactly what we asked Razorpay to collect.
  const paidAmount = Number(payment.amount);
  if (paidAmount !== order.amount || payment.currency !== order.currency
      || (orderEntity && (Number(orderEntity.amount) !== order.amount || orderEntity.currency !== order.currency))) {
    await client.query(
      "UPDATE razorpay_orders SET status = 'mismatch', last_error = $2, updated_at = now() WHERE id = $1",
      [order.id, `Webhook ${eventId}: paid ${paidAmount} ${payment.currency}, expected ${order.amount} ${order.currency}`]
    );
    payLogger.error('razorpay_amount_mismatch', { orderId: order.razorpay_order_id, paid: paidAmount, expected: order.amount });
    return { result: 'amount_mismatch' };
  }

  const { rows: txs } = await client.query('SELECT * FROM transactions WHERE id = $1 FOR UPDATE', [order.transaction_id]);
  const tx = txs[0];
  if (tx.merchant_id !== order.merchant_id || toPaise(tx.amount) !== order.amount || tx.currency !== order.currency) {
    await client.query("UPDATE razorpay_orders SET status = 'mismatch', last_error = $2, updated_at = now() WHERE id = $1", [order.id, `Webhook ${eventId}: order no longer matches its transaction`]);
    return { result: 'mapping_mismatch' };
  }

  // Already recovered through another order: never credit twice.
  if (tx.status === 'recovered') {
    await client.query(
      "UPDATE razorpay_orders SET status = 'paid_duplicate', razorpay_payment_id = $2, paid_at = now(), last_error = $3, updated_at = now() WHERE id = $1",
      [order.id, payment.id, 'Payment captured after the transaction was already recovered; refund manually.']
    );
    await audit(client, tx.id, 'payment_captured_duplicate', { razorpayOrderId: order.razorpay_order_id, razorpayPaymentId: payment.id, webhookEventId: eventId });
    return { result: 'duplicate_payment_needs_refund' };
  }

  await client.query(
    "UPDATE razorpay_orders SET status = 'paid', razorpay_payment_id = $2, paid_at = now(), updated_at = now() WHERE id = $1",
    [order.id, payment.id]
  );

  const details = {
    source: 'razorpay_webhook',
    webhookEvent: event,
    webhookEventId: eventId,
    razorpayOrderId: order.razorpay_order_id,
    razorpayPaymentId: payment.id,
    amount: paidAmount / 100,
    currency: payment.currency,
    method: payment.method,
  };

  if (tx.status === 'pending') {
    // Paid on the first try: there was never a failed payment to recover.
    await client.query(
      "UPDATE transactions SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb, updated_at = now() WHERE id = $1",
      [tx.id, JSON.stringify({ checkoutPaid: true, razorpayPaymentId: payment.id })]
    );
    await audit(client, tx.id, 'payment_captured', details);
    return { result: 'paid_first_attempt' };
  }

  await client.query(
    `UPDATE transactions SET status = 'recovered', updated_at = now(),
            metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
      WHERE id = $1 AND status <> 'recovered'`,
    [tx.id, JSON.stringify({ recoveredAmount: paidAmount / 100, recoveredVia: 'razorpay_checkout', razorpayPaymentId: payment.id, razorpayOrderId: order.razorpay_order_id })]
  );
  if (order.recovery_link_id) {
    await client.query('UPDATE recovery_links SET used_at = COALESCE(used_at, now()) WHERE id = $1', [order.recovery_link_id]);
  }
  await audit(client, tx.id, 'resolved', { ...details, caseId: order.decision_id });

  // Close the loop through the existing outcome pipeline, for the case this payment resolves.
  const { rows: decs } = order.decision_id
    ? await client.query('SELECT id, final_action, recommended_action FROM decisions WHERE id = $1', [order.decision_id])
    : await client.query('SELECT id, final_action, recommended_action FROM decisions WHERE transaction_id = $1 ORDER BY created_at DESC LIMIT 1', [tx.id]);
  const decision = decs[0];
  if (!decision) return { result: 'recovered_no_case' };

  return {
    result: 'recovered',
    publishOutcome: buildOutcome({ tx, order, decision, paymentId: payment.id, eventId, details }),
  };
}

function buildOutcome({ tx, order, decision, paymentId, eventId, details }) {
  return {
    eventId: stableUuid(`razorpay-recovered:${paymentId}`),
    eventType: EVENT_TYPES.RECOVERY_COMPLETED,
    occurredAt: new Date().toISOString(),
    transactionId: tx.id,
    caseId: decision.id,
    customerId: tx.customer_id,
    outcome: OUTCOME_TYPES.RECOVERED,
    toolName: decision.final_action || decision.recommended_action || undefined,
    recoveredAmount: order.amount / 100,
    currency: order.currency,
    details: { ...details, webhookEventId: eventId },
    version: 1,
  };
}

async function applyFailure(client, { eventId, order, payment }) {
  if (order.status === 'paid' || order.status === 'paid_duplicate') return { result: 'ignored_already_paid' }; // out-of-order
  const failureReason = mapRazorpayErrorToFailureReason(payment?.error_code, payment?.error_reason);
  const failure = {
    razorpayOrderId: order.razorpay_order_id,
    razorpayPaymentId: payment?.id,
    errorCode: payment?.error_code,
    errorReason: payment?.error_reason,
    errorDescription: payment?.error_description,
    webhookEventId: eventId,
  };
  await client.query('UPDATE razorpay_orders SET last_error = $2, updated_at = now() WHERE id = $1', [order.id, `${failure.errorCode || 'payment_failed'}: ${failure.errorDescription || ''}`.trim()]);

  if (order.purpose === 'recovery') {
    // The customer's recovery attempt failed: record it; the existing case already owns this payment.
    await audit(client, order.transaction_id, 'recovery_payment_failed', { ...failure, caseId: order.decision_id });
    return { result: 'recovery_attempt_failed' };
  }

  // Simulated purchase: the first failure turns the pending purchase into a failed payment and
  // queues it for the normal recovery pipeline. Later failures on the same order are recorded only.
  const { rows } = await client.query(
    `UPDATE transactions
        SET status = 'failed', failure_reason = $2, payment_method = $3, updated_at = now(),
            metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb
      WHERE id = $1 AND status = 'pending'
  RETURNING *`,
    [order.transaction_id, failureReason, mapPaymentMethod(payment?.method), JSON.stringify(failure)]
  );
  await audit(client, order.transaction_id, 'payment_failed', failure);
  if (!rows[0]) return { result: 'failure_recorded' };
  const tx = rows[0];
  return {
    result: 'failure_ingested',
    publishFailure: {
      transaction: { id: tx.id, customerId: tx.customer_id, amount: tx.amount, currency: tx.currency, paymentMethod: tx.payment_method, failureReason: tx.failure_reason, attemptCount: tx.attempt_count, metadata: tx.metadata },
      eventId: stableUuid(`razorpay-failed:${payment?.id || eventId}`),
    },
  };
}

async function republish(kind, razorpayOrderId, payment) {
  const { rows } = await pool.query(
    `SELECT o.*, t.id AS t_id, t.customer_id, t.amount AS t_amount, t.currency AS t_currency, t.payment_method, t.failure_reason, t.attempt_count, t.metadata,
            d.id AS d_id, d.final_action, d.recommended_action
       FROM razorpay_orders o JOIN transactions t ON t.id = o.transaction_id
       LEFT JOIN decisions d ON d.id = COALESCE(o.decision_id, (SELECT id FROM decisions WHERE transaction_id = t.id ORDER BY created_at DESC LIMIT 1))
      WHERE o.razorpay_order_id = $1`,
    [razorpayOrderId]
  );
  const r = rows[0];
  if (!r) return;
  if (kind === 'outcome' && r.status === 'paid' && r.d_id) {
    await outcomePublisher(buildOutcome({
      tx: { id: r.t_id, customer_id: r.customer_id },
      order: r,
      decision: { id: r.d_id, final_action: r.final_action, recommended_action: r.recommended_action },
      paymentId: r.razorpay_payment_id,
      eventId: 'redelivery',
      details: { source: 'razorpay_webhook', razorpayOrderId: r.razorpay_order_id, razorpayPaymentId: r.razorpay_payment_id },
    }));
    await pool.query('UPDATE razorpay_orders SET outcome_published = true, updated_at = now() WHERE id = $1', [r.id]);
    await markOutboxPublished({ topic: topicForKind(OUTBOX_KINDS.OUTCOME_EVENT), eventId: stableUuid(`razorpay-recovered:${r.razorpay_payment_id}`) }).catch(() => {});
  } else if (kind === 'payment_event') {
    const failureEventId = stableUuid(`razorpay-failed:${payment?.id || razorpayOrderId}`);
    await failurePublisher({
      transaction: { id: r.t_id, customerId: r.customer_id, amount: r.t_amount, currency: r.t_currency, paymentMethod: r.payment_method, failureReason: r.failure_reason, attemptCount: r.attempt_count, metadata: r.metadata },
      eventId: failureEventId,
    });
    await markOutboxPublished({ topic: topicForKind(OUTBOX_KINDS.PAYMENT_EVENT), eventId: failureEventId }).catch(() => {});
  }
}

async function audit(client, transactionId, eventTaken, details) {
  await client.query(
    "INSERT INTO messages (id, transaction_id, event_taken, channel, details) VALUES ($1, $2, $3, 'razorpay', $4::jsonb)",
    [crypto.randomUUID(), transactionId, eventTaken, JSON.stringify(details)]
  );
}

export { PaymentError, RazorpayError };
