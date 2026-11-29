import { pgTable, text, timestamp, integer, numeric, real, jsonb, index, uniqueIndex, boolean, primaryKey, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import crypto from 'crypto';

// Seeded by migration 0001. Rows created without an explicit merchant (internal/legacy callers)
// belong to this tenant; no login user is attached to it by default, so it is never exposed.
//
// Backend test runs redirect it to a throwaway per-process test merchant (RECOVERIQ_TEST_TENANT_ID,
// set by backend/tests/helpers/test-tenant.setup.js) so tests never write into the real Default
// Merchant. The override is ignored when NODE_ENV=production and is never set by deployments.
const TEST_TENANT_ID = process.env.NODE_ENV !== 'production' ? process.env.RECOVERIQ_TEST_TENANT_ID : undefined;
export const DEFAULT_MERCHANT_ID = TEST_TENANT_ID || 'merchant_default';

// 0a. Merchants Table (tenant)
export const merchants = pgTable('merchants', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull(),
  status: text('status').default('active').notNull(), // 'active', 'suspended'
  webhookSecret: text('webhook_secret').notNull(), // HMAC secret used to verify this merchant's Razorpay webhooks
  // Recovery kill switch (migration 0002). When true the Policy Engine blocks every automated
  // recovery action for this merchant; escalation and audit logging continue. Defaults to false,
  // so existing merchants keep their current behaviour.
  recoveryPaused: boolean('recovery_paused').default(false).notNull(),
  recoveryPausedAt: timestamp('recovery_paused_at', { withTimezone: true }),
  recoveryPausedBy: text('recovery_paused_by'), // merchant_users.id of the admin who last changed it
  recoveryPausedReason: text('recovery_paused_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 0b. Merchant Users Table (dashboard logins; each user belongs to exactly one merchant)
export const merchantUsers = pgTable('merchant_users', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'cascade' }).notNull(),
  email: text('email').notNull(), // stored lower-cased
  passwordHash: text('password_hash').notNull(), // scrypt$N$r$p$salt$hash
  role: text('role').default('viewer').notNull(), // 'viewer', 'reviewer', 'admin', 'platform_admin'
  status: text('status').default('active').notNull(), // 'active', 'disabled'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
}, (t) => ({
  emailUnique: uniqueIndex('merchant_users_email_unique').on(t.email),
  merchantIdx: index('merchant_users_merchant_idx').on(t.merchantId),
}));

// 1. Customers Table
export const customers = pgTable('customers', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'cascade' }).notNull(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  phone: text('phone'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  merchantEmailUnique: uniqueIndex('customers_merchant_email_unique').on(t.merchantId, t.email),
}));

// 2. Transactions Table
export const transactions = pgTable('transactions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'cascade' }).notNull(),
  customerId: text('customer_id').references(() => customers.id, { onDelete: 'cascade' }).notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  currency: text('currency').default('INR').notNull(),
  paymentMethod: text('payment_method').notNull(), // 'card', 'upi', 'netbanking', 'subscription_mandate'
  status: text('status').default('failed').notNull(), // 'pending', 'failed', 'recovered', 'abandoned', 'escalated'
  failureReason: text('failure_reason').notNull(), // 'insufficient_funds', 'card_expired', 'bank_outage', 'network_timeout', 'authentication_failed', 'high_risk_fraud'
  attemptCount: integer('attempt_count').default(1).notNull(),
  // When the last automated payment attempt was claimed (migration 0002). Drives the retry
  // cooldown; set atomically so concurrent attempts cannot both pass.
  lastRecoveryAttemptAt: timestamp('last_recovery_attempt_at', { withTimezone: true }),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  merchantCreatedIdx: index('transactions_merchant_created_idx').on(t.merchantId, t.createdAt),
}));

// 3. Decisions Table
export const decisions = pgTable('decisions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  transactionId: text('transaction_id').references(() => transactions.id, { onDelete: 'cascade' }).notNull(),
  agentAnalystResponse: jsonb('agent_analyst_response'),
  mlScore: real('ml_score'),
  recommendedAction: text('recommended_action').notNull(), // 'attempt_recovery', 'schedule_retry', 'send_recovery_message', 'escalate_to_human', 'log_outcome'
  guardrailResult: text('guardrail_result').notNull(), // 'ALLOW', 'REQUIRE_APPROVAL', 'BLOCK'
  finalAction: text('final_action'),
  reasoning: text('reasoning').notNull(),
  status: text('status').default('pending_review').notNull(), // 'pending_review', 'executed', 'rejected', 'modified', 'blocked'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // At most one case per consumed payment event (migration 0006). The recovery consumer stamps
  // lineage.pipelineEventId; a second run of the same event (stale worker, lease sweeper, in-process
  // retry) cannot create a second case and therefore cannot reach a second payment attempt.
  pipelineEventUnique: uniqueIndex('decisions_pipeline_event_uidx')
    .on(sql`(${t.agentAnalystResponse} -> 'lineage' ->> 'pipelineEventId')`)
    .where(sql`(${t.agentAnalystResponse} -> 'lineage' ->> 'pipelineEventId') IS NOT NULL`),
}));

// 4. Actions Table
export const actions = pgTable('actions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  decisionId: text('decision_id').references(() => decisions.id, { onDelete: 'cascade' }).notNull(),
  toolName: text('tool_name').notNull(),
  toolParams: jsonb('tool_params'),
  status: text('status').default('pending').notNull(), // 'pending', 'success', 'failed', 'skipped'
  result: jsonb('result'),
  executedAt: timestamp('executed_at', { withTimezone: true }).defaultNow().notNull(),
  // Delayed retry scheduler (feature #19, migration 0003). A successful schedule_retry action row is
  // the durable job. NULL job_status = not a scheduled-retry job. All timestamps are UTC (timestamptz).
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }), // when the retry becomes due
  jobStatus: text('job_status'), // 'scheduled' | 'processing' | 'executed' | 'blocked' | 'skipped' | 'failed'
  jobAttempts: integer('job_attempts').default(0).notNull(), // claims so far (bounds worker retries)
  jobLockedBy: text('job_locked_by'), // worker id holding the lease
  jobLockedAt: timestamp('job_locked_at', { withTimezone: true }), // lease start; stale leases are recovered
  jobFinishedAt: timestamp('job_finished_at', { withTimezone: true }),
  jobLastError: text('job_last_error'),
  jobResult: jsonb('job_result'), // retry decision id, policy outcome, reasons, outcome-publish state
}, (t) => ({
  jobDueIdx: index('actions_job_due_idx').on(t.jobStatus, t.scheduledFor),
}));

// 5. Messages Table
export const messages = pgTable('messages', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  transactionId: text('transaction_id').references(() => transactions.id, { onDelete: 'cascade' }).notNull(),
  eventTaken: text('event_taken').notNull(), // 'recovery_link_sent', 'retry_scheduled', 'escalated', 'resolved'
  channel: text('channel').default('email').notNull(), // 'email', 'sms', 'whatsapp'
  details: jsonb('details'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 6. Overrides Table
export const overrides = pgTable('overrides', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  decisionId: text('decision_id').references(() => decisions.id, { onDelete: 'cascade' }).notNull(),
  merchantAction: text('merchant_action'),
  merchantReasoning: text('merchant_reasoning').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 7. Recovery Links Table
export const recoveryLinks = pgTable('recovery_links', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  transactionId: text('transaction_id').references(() => transactions.id, { onDelete: 'cascade' }).notNull(),
  token: text('token').unique().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// 7b. Razorpay orders (features #2 and #23, migration 0004). Every order RecoverIQ creates in
// Razorpay test mode, tied to the payment it collects for. The amount is copied from the transaction
// on the server, never from the browser. Only a verified webhook moves an order to 'paid'.
export const razorpayOrders = pgTable('razorpay_orders', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  razorpayOrderId: text('razorpay_order_id').notNull(),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'cascade' }).notNull(),
  transactionId: text('transaction_id').references(() => transactions.id, { onDelete: 'cascade' }).notNull(),
  decisionId: text('decision_id').references(() => decisions.id, { onDelete: 'set null' }), // recovery case, if any
  recoveryLinkId: text('recovery_link_id').references(() => recoveryLinks.id, { onDelete: 'set null' }),
  purpose: text('purpose').notNull(), // 'simulated_purchase' | 'recovery'
  amount: integer('amount').notNull(), // smallest currency unit (paise), as sent to Razorpay
  currency: text('currency').notNull(),
  status: text('status').default('created').notNull(), // 'created' | 'paid' | 'paid_duplicate' | 'mismatch'
  razorpayPaymentId: text('razorpay_payment_id'), // the payment that paid this order
  checkoutVerifiedAt: timestamp('checkout_verified_at', { withTimezone: true }), // browser handler signature checked (informational only)
  paidAt: timestamp('paid_at', { withTimezone: true }), // set only from a verified webhook
  lastError: text('last_error'),
  outcomePublished: boolean('outcome_published'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orderIdUnique: uniqueIndex('razorpay_orders_order_id_unique').on(t.razorpayOrderId),
  paymentIdUnique: uniqueIndex('razorpay_orders_payment_id_unique').on(t.razorpayPaymentId),
  transactionIdx: index('razorpay_orders_transaction_idx').on(t.transactionId),
  linkIdx: index('razorpay_orders_link_idx').on(t.recoveryLinkId, t.status),
}));

// 7c. Razorpay webhook deliveries already processed (event-level idempotency, migration 0004).
export const razorpayWebhookEvents = pgTable('razorpay_webhook_events', {
  eventId: text('event_id').primaryKey(), // X-Razorpay-Event-Id (falls back to a body hash)
  event: text('event').notNull(),
  merchantId: text('merchant_id'),
  razorpayOrderId: text('razorpay_order_id'),
  razorpayPaymentId: text('razorpay_payment_id'),
  result: text('result'),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
});

// 7d. Durable Kafka event idempotency ledger (migration 0005). One row per (logical consumer, event):
// the PRIMARY KEY is the guarantee that a consumer applies an event's business effects at most once,
// whatever Redis TTLs, consumer-group ids or Kafka offsets say. Append/update only; never deleted.
//   consumer: logical handler, NOT the Kafka group id ('recovery_pipeline', 'outcome_reconciler',
//             'dlq_replay'), so a new or reset group cannot re-run history.
//   event_id: the event's own eventId (for 'dlq_replay': the DLQ record id).
//   status:   'processing' (claimed, lease until lease_expires_at) | 'completed' | 'dead_lettered'
//             (failed and routed to the DLQ; only an operator replay re-runs it) | 'failed' (replay
//             publish failed; may be retried) | 'reconciliation_required' (a crashed run left an
//             external action whose result is unknown; never retried automatically, migration 0006).
//   payload / claimed_by / last_error (migration 0006): the validated event (lets the lease sweeper
//             resume or dead-letter a stranded event), the worker holding the lease, the last failure.
// See docs/kafka-idempotency.md.
export const processedEvents = pgTable('processed_events', {
  consumer: text('consumer').notNull(),
  eventId: text('event_id').notNull(),
  status: text('status').notNull(),
  topic: text('topic'),
  partition: integer('partition'),
  kafkaOffset: text('kafka_offset'),
  consumerGroup: text('consumer_group'),
  transactionId: text('transaction_id'),
  merchantId: text('merchant_id'),
  originalEventId: text('original_event_id'), // for replays: the event this one replays
  replayedFromDlqId: text('replayed_from_dlq_id'),
  attempts: integer('attempts').default(1).notNull(),
  result: jsonb('result'),
  payload: jsonb('payload'),
  claimedBy: text('claimed_by'),
  lastError: text('last_error'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ name: 'processed_events_pkey', columns: [t.consumer, t.eventId] }),
  check('processed_events_status_check', sql`${t.status} IN ('processing', 'completed', 'dead_lettered', 'failed', 'reconciliation_required')`),
  index('processed_events_transaction_idx').on(t.transactionId),
  index('processed_events_original_event_idx').on(t.originalEventId),
  index('processed_events_status_idx').on(t.status, t.leaseExpiresAt),
]);

// Durable API / webhook ingestion idempotency (migration 0007). One row per accepted incoming event,
// unique per (merchant, source, external id): a repeated HTTP request or webhook delivery can never
// create a second payment record or Kafka event, whatever Redis remembers.
//   source:      'api' (simulate / API callers) | 'razorpay_webhook' (per-merchant payment.failed for
//                payments RecoverIQ did not create). Checkout-order webhooks keep razorpay_webhook_events.
//   external_id: the caller's idempotency key (Idempotency-Key header, Razorpay payment id, ...).
//   status:      'accepted' (stored with its outbox row in one transaction) | 'backfilled' (migration).
// See docs/ingestion-idempotency.md.
export const ingestionEvents = pgTable('ingestion_events', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  merchantId: text('merchant_id').notNull(),
  source: text('source').notNull(),
  externalId: text('external_id').notNull(),
  eventId: text('event_id'), // Kafka eventId of the accepted event (null for backfilled rows)
  transactionId: text('transaction_id'),
  customerId: text('customer_id'),
  requestHash: text('request_hash'), // business fields only; a reused key with a different body is detected
  requestPayload: jsonb('request_payload'), // the event as received (audit)
  status: text('status').notNull(),
  duplicateCount: integer('duplicate_count').default(0).notNull(),
  lastDuplicateAt: timestamp('last_duplicate_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('ingestion_events_identity_uidx').on(t.merchantId, t.source, t.externalId),
  index('ingestion_events_transaction_idx').on(t.transactionId),
  check('ingestion_events_status_check', sql`${t.status} IN ('accepted', 'backfilled')`),
]);

// Transactional outbox (migration 0007). A Kafka message is written here in the SAME database
// transaction as the business change that produces it, so an accepted event can never be lost between
// commit and publish. Published inline right after commit; the outbox relay (kafka/outbox-relay.worker.js)
// publishes whatever is still pending. Consumers de-duplicate by eventId, so a re-publish is harmless.
export const eventOutbox = pgTable('event_outbox', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  topic: text('topic').notNull(),
  kind: text('kind').notNull(), // 'payment_event' | 'outcome_event'
  eventId: text('event_id').notNull(),
  messageKey: text('message_key'),
  payload: jsonb('payload').notNull(),
  source: text('source'),
  merchantId: text('merchant_id'),
  transactionId: text('transaction_id'),
  status: text('status').default('pending').notNull(), // 'pending' | 'published'
  attempts: integer('attempts').default(0).notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  lockedBy: text('locked_by'),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('event_outbox_topic_event_uidx').on(t.topic, t.eventId),
  index('event_outbox_pending_idx').on(t.status, t.nextAttemptAt),
  check('event_outbox_status_check', sql`${t.status} IN ('pending', 'published')`),
  check('event_outbox_kind_check', sql`${t.kind} IN ('payment_event', 'outcome_event')`),
]);

// 8. Chat History Table
export const chatHistory = pgTable('chat_history', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  sessionId: text('session_id').notNull(),
  role: text('role').notNull(), // 'user', 'assistant', 'system'
  content: text('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
