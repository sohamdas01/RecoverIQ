/**
 * Case explanation: the verified payment behind a recovered transaction (recoveredPayment), which
 * the case page shows as its own "Payment recovered" step.
 *  - paidAt is the paid Razorpay order's paid_at, never the recovery link / action time
 *  - only a 'paid' order counts (not 'created' or 'paid_duplicate'), and only one is returned
 *  - an open payment, or a recovered one without a verified order, has none
 *  - reading the explanation writes nothing
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { seedVerifiedPayment } from './helpers/payment-provenance-fixtures.js';
import { ObservabilityService } from '../services/observability/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction, getVerifiedRecoveryPayment } from '../db/queries/transactions.queries.js';
import { createDecision } from '../db/queries/decisions.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';

const LINK_SENT_AT = new Date('2026-01-10T09:00:00Z');
const PAID_AT = new Date('2026-01-10T18:45:30Z');

describe('Case explanation: verified recovered payment', () => {
  let merchant;
  let customer;

  before(async () => {
    merchant = await createTestMerchant('Recovered Payment Timeline');
    customer = await findOrCreateCustomer({ merchantId: merchant.id, name: 'Timeline Customer', email: `timeline.${crypto.randomUUID()}@example.com` });
  });

  after(async () => {
    await disconnectKafka().catch(() => {});
    await disconnectRedis().catch(() => {});
    await closeDatabasePool().catch(() => {});
  });

  async function seedCase({ txStatus = 'failed' } = {}) {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount: 1499, currency: 'INR', paymentMethod: 'card',
      status: 'failed', failureReason: 'card_expired', attemptCount: 1,
    });
    const decision = await createDecision({
      transactionId: tx.id, recommendedAction: 'send_recovery_message', guardrailResult: 'ALLOW', reasoning: 'test', mlScore: 0.7,
    });
    // The recovery link action ran well before the customer paid.
    await pool.query(
      `INSERT INTO actions (id, decision_id, tool_name, tool_params, result, status, executed_at)
       VALUES ($1, $2, 'send_recovery_message', '{}'::jsonb, '{}'::jsonb, 'success', $3)`,
      [crypto.randomUUID(), decision.id, LINK_SENT_AT]
    );
    if (txStatus !== 'failed') await pool.query('UPDATE transactions SET status = $2 WHERE id = $1', [tx.id, txStatus]);
    return { tx, decision };
  }

  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*) FROM razorpay_orders)::int AS orders, (SELECT count(*) FROM messages)::int AS messages,
            (SELECT count(*) FROM razorpay_webhook_events)::int AS webhooks, (SELECT count(*) FROM event_outbox)::int AS outbox`
  )).rows[0];

  it('uses the paid order\'s paid_at, not the recovery link time, and writes nothing', async () => {
    const { tx, decision } = await seedCase({ txStatus: 'recovered' });
    const { order } = await seedVerifiedPayment(tx.id, { caseId: decision.id });
    await pool.query('UPDATE razorpay_orders SET paid_at = $2 WHERE id = $1', [order.id, PAID_AT]);

    const before = await counts();
    const explanation = await ObservabilityService.getDecisionExplanation(decision.id, { merchantId: merchant.id });
    assert.deepStrictEqual(await counts(), before, 'reading a case must not create orders, audits, webhooks or events');

    const payment = explanation.recoveredPayment;
    assert.ok(payment, 'a recovered payment with a paid order has a verified payment');
    assert.strictEqual(new Date(payment.paidAt).toISOString(), PAID_AT.toISOString());
    assert.notStrictEqual(new Date(payment.paidAt).toISOString(), new Date(explanation.execution.executedAt).toISOString());
    assert.strictEqual(payment.amount, 1499);
    assert.strictEqual(payment.currency, 'INR');
    assert.strictEqual(payment.providerPaymentId, order.razorpay_payment_id);
    assert.strictEqual(payment.provider, 'razorpay');
  });

  it('returns one payment: a later duplicate or an unpaid order never replaces the recovery', async () => {
    const { tx, decision } = await seedCase({ txStatus: 'recovered' });
    const { order } = await seedVerifiedPayment(tx.id, { caseId: decision.id });
    await pool.query('UPDATE razorpay_orders SET paid_at = $2 WHERE id = $1', [order.id, PAID_AT]);
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    await pool.query(
      `INSERT INTO razorpay_orders (id, razorpay_order_id, merchant_id, transaction_id, purpose, amount, currency, status, razorpay_payment_id, paid_at)
       VALUES ($1, $2, $3, $4, 'recovery', 149900, 'INR', 'paid_duplicate', $5, $6),
              ($7, $8, $3, $4, 'recovery', 149900, 'INR', 'created', NULL, NULL)`,
      [crypto.randomUUID(), `order_testdup${suffix}`, merchant.id, tx.id, `pay_testdup${suffix}`, new Date(PAID_AT.getTime() + 60000),
        crypto.randomUUID(), `order_testnew${suffix}`]
    );

    const payment = await getVerifiedRecoveryPayment(tx.id);
    assert.strictEqual(payment.providerPaymentId, order.razorpay_payment_id);
    assert.strictEqual(new Date(payment.paidAt).toISOString(), PAID_AT.toISOString());
  });

  it('has no verified payment for an open payment, or a recovered one without a paid order', async () => {
    const open = await seedCase();
    const openExplanation = await ObservabilityService.getDecisionExplanation(open.decision.id, { merchantId: merchant.id });
    assert.strictEqual(openExplanation.recoveredPayment, null);

    const noOrder = await seedCase({ txStatus: 'recovered' });
    const noOrderExplanation = await ObservabilityService.getDecisionExplanation(noOrder.decision.id, { merchantId: merchant.id });
    assert.strictEqual(noOrderExplanation.recoveredPayment, null);
  });
});
