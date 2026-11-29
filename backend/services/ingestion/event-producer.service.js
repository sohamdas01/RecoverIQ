import crypto from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { findOrCreateCustomer } from '../../db/queries/customers.queries.js';
import { createTransaction } from '../../db/queries/transactions.queries.js';
import { getCachedJson, setCachedJson } from '../../redis/redis.client.js';
import { EVENT_TYPES, FAILURE_REASONS, PAYMENT_METHODS } from '../../kafka/schemas/events.schema.js';
import { OUTBOX_KINDS, enqueueOutbox, publishNow, publishOutboxMessage, topicForKind } from '../../kafka/outbox.js';
import { DEFAULT_MERCHANT_ID, ingestionEvents } from '../../../drizzle/schema.js';
import { logger } from '../logger/index.js';
import { metrics } from '../metrics/index.js';

const ingestLogger = logger.withComponent('ingestion');

/** Where an incoming event came from. Part of its durable identity (merchant, source, external id). */
export const INGESTION_SOURCES = Object.freeze({
  API: 'api', // simulate endpoints and other authenticated API callers
  RAZORPAY_WEBHOOK: 'razorpay_webhook', // per-merchant payment.failed for payments RecoverIQ did not create
});

const CACHE_TTL_SECONDS = 86400;

/** Deterministic UUID (version-5 layout) derived from a stable key. */
function deriveUuid(key) {
  const b = crypto.createHash('sha256').update(key).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The Kafka eventId of an ingested event, derived from its durable identity. Stable across retries of
 * the same request, and never shared between merchants even if two of them send the same id (a
 * client-supplied id is never used as the Kafka eventId, because consumers de-duplicate by eventId).
 */
export function ingestionEventId(merchantId, source, externalId) {
  return deriveUuid(`ingestion:${merchantId}:${source}:${externalId}`);
}

/** Business fields only: identifies "the same event" even if delivery metadata (timestamps) differs. */
function requestHashOf({ amount, currency, paymentMethod, failureReason, email, attemptCount }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ amount: Number(amount).toFixed(2), currency, paymentMethod, failureReason, email: String(email).toLowerCase(), attemptCount }))
    .digest('hex');
}

/** The payment-events message for a stored transaction (no customer PII). */
export function buildFailureEventForTransaction(transaction, { eventId, occurredAt = null, eventType = null } = {}) {
  return {
    eventId: eventId || crypto.randomUUID(),
    eventType: eventType || (transaction.paymentMethod === 'subscription_mandate' ? EVENT_TYPES.SUBSCRIPTION_FAILED : EVENT_TYPES.PAYMENT_FAILED),
    occurredAt: occurredAt || new Date().toISOString(),
    transactionId: transaction.id,
    customerId: transaction.customerId,
    payload: {
      amount: parseFloat(transaction.amount),
      currency: transaction.currency,
      paymentMethod: transaction.paymentMethod,
      failureReason: transaction.failureReason,
      attemptCount: transaction.attemptCount,
      metadata: transaction.metadata || {},
    },
    version: 1,
  };
}

let ingestionHooks = null;
/** Test seam: `{ afterCommit(info) }` is awaited right after the ingestion commit, before publishing. */
export function __setIngestionHooksForTests(hooks = null) {
  ingestionHooks = hooks;
}

export class EventProducerService {
  /**
   * Publishes the payment-failed event for a transaction that already exists in PostgreSQL (e.g. a
   * Razorpay checkout order whose payment just failed). The caller has already stored the failure
   * (and, since migration 0007, the matching outbox row in the same transaction); this is the inline
   * publish. `eventId` should be stable for the same failure so a re-publish is de-duplicated downstream.
   */
  static async publishFailureForExistingTransaction({ transaction, eventId, occurredAt }) {
    const paymentEvent = buildFailureEventForTransaction(transaction, { eventId, occurredAt });
    const publishResult = await publishOutboxMessage(OUTBOX_KINDS.PAYMENT_EVENT, paymentEvent);
    return { success: true, status: 'queued', eventId: paymentEvent.eventId, transactionId: transaction.id, topic: publishResult?.topic };
  }

  /**
   * Ingests one payment failure: durable de-duplication, persistence and Kafka publication.
   *
   * Identity: (merchantId, source, externalId), unique in PostgreSQL (ingestion_events). externalId is
   * the caller's idempotency key (Idempotency-Key header, Razorpay payment id, legacy eventId). Without
   * one, every call is a distinct event.
   *
   * In ONE database transaction: the identity row, the customer, the failed transaction and the Kafka
   * message in the outbox. Then (after commit) the message is published inline; if Kafka is down or the
   * process dies first, the outbox relay publishes it. So:
   *   - a repeat (sequential or concurrent, any time later, Redis or not) returns 'duplicate' and
   *     creates nothing;
   *   - 'queued'   = stored and published;
   *   - 'accepted' = stored durably, publication pending (the relay will publish it);
   *   - an error   = nothing was stored (safe to retry with the same key).
   *
   * `input.merchantId` names the owning tenant (HTTP callers always set it from the authenticated
   * merchant or the verified webhook route). Internal callers that omit it write to the default tenant.
   */
  static async ingestAndPublishPaymentFailure(input) {
    // 1. Basic Input Validation
    if (!input) {
      throw new Error('Missing event payload');
    }

    const amount = Number(input.amount);
    if (!amount || isNaN(amount) || amount <= 0) {
      throw new Error('Invalid amount: amount must be a positive number');
    }

    if (!input.customer?.email) {
      throw new Error('Customer email is required for ingestion');
    }

    const paymentMethod = input.paymentMethod || 'card';
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      throw new Error(`Invalid paymentMethod '${paymentMethod}'. Allowed: ${PAYMENT_METHODS.join(', ')}`);
    }

    const failureReason = input.failureReason || 'insufficient_funds';
    if (!FAILURE_REASONS.includes(failureReason)) {
      throw new Error(`Invalid failureReason '${failureReason}'. Allowed: ${FAILURE_REASONS.join(', ')}`);
    }

    const merchantId = input.merchantId || DEFAULT_MERCHANT_ID;
    const source = Object.values(INGESTION_SOURCES).includes(input.source) ? input.source : INGESTION_SOURCES.API;
    const currency = input.currency || 'INR';
    const attemptCount = input.attemptCount || 1;

    // 2. Durable identity (namespaced per merchant and source, so one tenant can never suppress another's events)
    const clientKey = input.idempotencyKey || input.metadata?.razorpayPaymentId || input.eventId || null;
    const externalId = clientKey ? String(clientKey).slice(0, 255) : `auto_${crypto.randomUUID()}`;
    const requestHash = requestHashOf({ amount, currency, paymentMethod, failureReason, email: input.customer.email, attemptCount });
    const cacheKey = `idempotency:ingest:${merchantId}:${source}:${externalId}`;
    const identity = and(
      eq(ingestionEvents.merchantId, merchantId),
      eq(ingestionEvents.source, source),
      eq(ingestionEvents.externalId, externalId),
    );

    // 2a. Fast path (cache only; written after commit). A miss or an expired key falls through to PostgreSQL.
    if (clientKey) {
      const cached = await getCachedJson(cacheKey);
      if (cached && cached.requestHash === requestHash) {
        metrics.recordIngestion(source, 'duplicate', 'redis');
        return EventProducerService.duplicateResponse(externalId, cached, 'redis');
      }
    }

    // 3. One transaction: identity + customer + transaction + outbox message.
    const eventId = ingestionEventId(merchantId, source, externalId);
    const created = await db.transaction(async (tx) => {
      // A concurrent identical request blocks here on the unique index until this one commits, then
      // gets no row back (duplicate). If this transaction rolls back, the other one proceeds.
      const [identityRow] = await tx.insert(ingestionEvents).values({
        merchantId,
        source,
        externalId,
        eventId,
        requestHash,
        requestPayload: { ...input, receivedAt: new Date().toISOString() },
        status: 'accepted',
      }).onConflictDoNothing().returning({ id: ingestionEvents.id });
      if (!identityRow) return null;

      const customer = await findOrCreateCustomer({
        merchantId,
        name: input.customer.name || 'Customer',
        email: input.customer.email,
        phone: input.customer.phone || null,
      }, tx);

      const transaction = await createTransaction({
        merchantId,
        customerId: customer.id,
        amount,
        currency,
        paymentMethod,
        status: 'failed',
        failureReason,
        attemptCount,
        metadata: input.metadata || {},
      }, tx);

      // Minimal normalized event (NO customer PII in the Kafka message)
      const paymentEvent = buildFailureEventForTransaction(transaction, {
        eventId,
        occurredAt: input.timestamp || null,
        eventType: input.eventType || null,
      });
      const outbox = await enqueueOutbox({
        kind: OUTBOX_KINDS.PAYMENT_EVENT,
        payload: paymentEvent,
        source: `ingestion:${source}`,
        merchantId,
        transactionId: transaction.id,
      }, tx);

      await tx.update(ingestionEvents)
        .set({ transactionId: transaction.id, customerId: customer.id })
        .where(eq(ingestionEvents.id, identityRow.id));

      return { customer, transaction, paymentEvent, outbox };
    });

    // 4. Duplicate: report what the first request created; nothing new is stored or published.
    if (!created) {
      const [existing] = await db.update(ingestionEvents)
        .set({ duplicateCount: sql`${ingestionEvents.duplicateCount} + 1`, lastDuplicateAt: sql`now()` })
        .where(identity)
        .returning();
      const mismatch = Boolean(existing?.requestHash && existing.requestHash !== requestHash);
      if (mismatch && input.strictIdempotencyKey === true) {
        // HTTP Idempotency-Key semantics: a key reused for a different request is an error. Internal
        // callers keep the original contract (same key = duplicate, flagged payloadMismatch).
        const err = new Error('This Idempotency-Key was already used for a different payment event.');
        err.statusCode = 409;
        err.code = 'IDEMPOTENCY_KEY_REUSED';
        throw err;
      }
      const summary = {
        eventId: existing?.eventId || null,
        transactionId: existing?.transactionId || null,
        customerId: existing?.customerId || null,
        requestHash: existing?.requestHash || null,
      };
      if (!mismatch) await setCachedJson(cacheKey, summary, CACHE_TTL_SECONDS);
      metrics.recordIngestion(source, 'duplicate', 'database');
      ingestLogger.warn('ingestion_duplicate', { merchantId, source, externalId, eventId: summary.eventId, payloadMismatch: mismatch });
      return EventProducerService.duplicateResponse(externalId, summary, 'database', mismatch);
    }

    const { customer, transaction, paymentEvent, outbox } = created;
    metrics.recordIngestion(source, 'accepted', 'database');
    if (clientKey) {
      await setCachedJson(cacheKey, { eventId, transactionId: transaction.id, customerId: customer.id, requestHash }, CACHE_TTL_SECONDS);
    }
    if (ingestionHooks?.afterCommit) await ingestionHooks.afterCommit({ eventId, transactionId: transaction.id });

    // 5. Publish inline; on failure the outbox relay publishes it later (the event is already safe).
    const published = await publishNow({ kind: outbox.kind, topic: outbox.topic, eventId, payload: paymentEvent });
    if (published.published) {
      const publishResult = published.publishResult || {};
      return {
        success: true,
        status: 'queued',
        eventId,
        transactionId: transaction.id,
        customerId: customer.id,
        topic: publishResult.topic || topicForKind(OUTBOX_KINDS.PAYMENT_EVENT),
        partition: publishResult.partition,
        offset: publishResult.offset,
        transaction,
        customer,
        idempotencyKey: clientKey ? externalId : undefined,
        message: 'Payment failure event successfully queued to Kafka for recovery processing',
      };
    }

    ingestLogger.error('ingestion_publish_deferred_to_outbox', { eventId, transactionId: transaction.id, error: published.error?.message });
    return {
      success: true,
      status: 'accepted',
      queued: false,
      publishPending: true,
      eventId,
      transactionId: transaction.id,
      customerId: customer.id,
      transaction,
      customer,
      idempotencyKey: clientKey ? externalId : undefined,
      message: 'Payment failure event accepted and stored durably. The message broker is unavailable right now; it will be published automatically.',
    };
  }

  static duplicateResponse(idempotencyKey, summary, via, payloadMismatch = false) {
    return {
      success: true,
      status: 'duplicate',
      isDuplicate: true,
      message: 'Payment failure event already accepted and queued for processing',
      idempotencyKey,
      eventId: summary.eventId,
      transactionId: summary.transactionId,
      dedupedBy: via,
      ...(payloadMismatch ? { payloadMismatch: true } : {}),
    };
  }
}
