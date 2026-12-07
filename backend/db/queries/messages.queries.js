import { db, pool } from '../index.js';
import { messages, transactions } from '../../../drizzle/schema.js';
import { eq, desc, getTableColumns } from 'drizzle-orm';

export async function createMessage(data) {
  const [msg] = await db.insert(messages).values({
    transactionId: data.transactionId,
    eventTaken: data.eventTaken,
    channel: data.channel || 'email',
    details: data.details || {},
  }).returning();
  return msg;
}

export async function getMessagesByTransactionId(transactionId) {
  return db
    .select()
    .from(messages)
    .where(eq(messages.transactionId, transactionId))
    .orderBy(desc(messages.createdAt));
}

export async function getRecentMessages(limit = 50, { merchantId } = {}) {
  if (merchantId) {
    // Messages carry no tenant column: ownership comes from the parent transaction
    return db
      .select(getTableColumns(messages))
      .from(messages)
      .innerJoin(transactions, eq(messages.transactionId, transactions.id))
      .where(eq(transactions.merchantId, merchantId))
      .orderBy(desc(messages.createdAt))
      .limit(limit);
  }
  return db
    .select()
    .from(messages)
    .orderBy(desc(messages.createdAt))
    .limit(limit);
}

/**
 * Records the email provider's answer on a recovery_link_sent message (details.delivery). The rest of
 * the details, including the recovery URL, stays as it is.
 */
export async function updateMessageDelivery(messageId, delivery) {
  const { rows } = await pool.query(
    `UPDATE messages SET details = jsonb_set(COALESCE(details, '{}'::jsonb), '{delivery}', $2::jsonb, true)
      WHERE id = $1 RETURNING id`,
    [messageId, JSON.stringify(delivery)]
  );
  return rows[0] || null;
}

/**
 * The recovery email already accepted by (or possibly handed to) the provider for this payment whose
 * link can still be used, or null. Used so a retried or repeated execution does not email twice.
 */
export async function findActiveRecoveryEmail(transactionId) {
  const { rows } = await pool.query(
    `SELECT m.id AS message_id, m.channel, m.details, l.id AS link_id, l.token, l.expires_at
       FROM messages m
       JOIN recovery_links l ON l.id = m.details->>'recoveryLinkId' AND l.transaction_id = m.transaction_id
      WHERE m.transaction_id = $1
        AND m.event_taken = 'recovery_link_sent'
        AND m.details->'delivery'->>'status' IN ('accepted', 'sending', 'unconfirmed')
        AND l.used_at IS NULL
        AND l.expires_at > now()
      ORDER BY m.created_at DESC
      LIMIT 1`,
    [transactionId]
  );
  return rows[0] || null;
}
