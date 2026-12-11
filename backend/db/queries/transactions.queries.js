import { db, pool } from '../index.js';
import { transactions, customers, DEFAULT_MERCHANT_ID } from '../../../drizzle/schema.js';
import { and, eq, desc, sql } from 'drizzle-orm';

/** @param {Object} [executor] drizzle transaction to run in (defaults to the pool) */
export async function createTransaction(data, executor = db) {
  const [tx] = await executor.insert(transactions).values({
    merchantId: data.merchantId || DEFAULT_MERCHANT_ID,
    customerId: data.customerId,
    amount: Number(data.amount).toFixed(2),
    currency: data.currency || 'INR',
    paymentMethod: data.paymentMethod,
    status: data.status || 'failed',
    failureReason: data.failureReason,
    attemptCount: data.attemptCount || 1,
    metadata: data.metadata || {},
  }).returning();
  return tx;
}

/**
 * @param {string} id
 * @param {{ merchantId?: string }} [scope] When merchantId is given, only that merchant's
 *   transaction is visible (other tenants' rows read as "not found"). Omit for internal use.
 */
export async function getTransactionById(id, { merchantId } = {}) {
  const [tx] = await db
    .select({
      transaction: transactions,
      customer: customers,
    })
    .from(transactions)
    .innerJoin(customers, eq(transactions.customerId, customers.id))
    .where(
      merchantId
        ? and(eq(transactions.id, id), eq(transactions.merchantId, merchantId))
        : eq(transactions.id, id)
    )
    .limit(1);
  return tx || null;
}

/**
 * Settled-payment rule, checked inside the UPDATE itself (no read-then-write window): 'recovered' is
 * final, and 'abandoned' can only become 'recovered'. A refused change leaves the row untouched and
 * returns it as it is, so a late or concurrent writer can never move a settled payment back.
 */
export async function updateTransactionStatus(id, status, incrementAttempt = false) {
  const [updated] = await db
    .update(transactions)
    .set({
      status,
      attemptCount: incrementAttempt ? sql`${transactions.attemptCount} + 1` : transactions.attemptCount,
      updatedAt: new Date(),
    })
    .where(and(
      eq(transactions.id, id),
      sql`NOT (${transactions.status} = 'recovered' AND ${status}::text <> 'recovered')`,
      sql`NOT (${transactions.status} = 'abandoned' AND ${status}::text NOT IN ('recovered', 'abandoned'))`
    ))
    .returning();
  if (updated) return updated;
  const [current] = await db.select().from(transactions).where(eq(transactions.id, id)).limit(1);
  return current || null;
}

export async function updateTransaction(id, updates) {
  const [updated] = await db
    .update(transactions)
    .set({
      ...updates,
      updatedAt: new Date(),
    })
    .where(eq(transactions.id, id))
    .returning();
  return updated;
}

export async function getRecentTransactions(limit = 50, { merchantId } = {}) {
  const query = db
    .select({
      transaction: transactions,
      customer: customers,
    })
    .from(transactions)
    .innerJoin(customers, eq(transactions.customerId, customers.id));

  return (merchantId ? query.where(eq(transactions.merchantId, merchantId)) : query)
    .orderBy(desc(transactions.createdAt))
    .limit(limit);
}

/**
 * Read-only: the verified payment that recovered this transaction, if any. A razorpay_orders row
 * reaches status 'paid' (with paid_at) only through a signature-verified Razorpay webhook, so paid_at
 * is when the payment was confirmed. A 'paid_duplicate' order is an extra payment on a transaction
 * that was already settled, never the recovery itself. Returns null when no verified payment exists.
 */
export async function getVerifiedRecoveryPayment(transactionId) {
  const { rows } = await pool.query(
    `SELECT paid_at, amount, currency, razorpay_payment_id
       FROM razorpay_orders
      WHERE transaction_id = $1 AND status = 'paid' AND paid_at IS NOT NULL
      ORDER BY paid_at ASC
      LIMIT 1`,
    [transactionId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    paidAt: row.paid_at,
    amount: Number(row.amount) / 100,
    currency: row.currency,
    providerPaymentId: row.razorpay_payment_id,
    provider: 'razorpay',
  };
}

export async function getCustomerStats(customerId) {
  const customerTxs = await db
    .select()
    .from(transactions)
    .where(eq(transactions.customerId, customerId));

  let previousSuccesses = 0;
  let previousFailures = 0;
  let previousRecoverySuccess = false;

  for (const tx of customerTxs) {
    if (tx.status === 'recovered' || tx.status === 'success') {
      previousSuccesses += 1;
      previousRecoverySuccess = true;
    } else if (tx.status === 'failed' || tx.status === 'abandoned') {
      previousFailures += 1;
    }
  }

  return {
    previousSuccesses,
    previousFailures,
    previousRecoverySuccess,
  };
}

