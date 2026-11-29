# Durable ingestion idempotency and the transactional outbox

Incoming payment events are de-duplicated in PostgreSQL. A repeated HTTP request or webhook delivery therefore never creates a second payment record or Kafka event. An accepted event is never lost between being saved and being published to Kafka.

Redis is only a cache. Migration `0007_durable_ingestion_outbox` adds two tables; see "Tables" below.

## Ingress paths

| Path | Before | Now |
|---|---|---|
| `POST /api/simulate/purchase` and `/batch` (the UI simulator, and `scripts/synthetic-data`) | Redis only. The key was `sim_${Date.now()}`, so a retried request always created a new event. | **`ingestion_events`** plus the outbox. An optional **`Idempotency-Key`** header makes retries safe. A batch uses `<key>:<index>` per item. Without the header, every request is a new event. |
| `POST /api/webhooks/razorpay/:merchantId`, `payment.failed` for a payment RecoverIQ did not create | Redis only, keyed by Razorpay payment id. A Kafka outage, or a crash after the delivery was recorded, lost the payment, because the redelivery was treated as a duplicate. | **`ingestion_events`** (source `razorpay_webhook`, key = Razorpay payment id) plus the outbox. The hand-off is recorded in the delivery's own transaction, and a redelivery re-runs the idempotent ingestion. |
| Checkout-order webhooks (`/razorpay-checkout`, and per-merchant events for orders RecoverIQ created) | Durable already: `razorpay_webhook_events` in one transaction with the state change. Publishing happened after commit, so a crash there lost the Kafka message. | Unchanged dedup and signature verification. The outcome or payment message is now also written to the **outbox in the same transaction**. |
| Kafka consumers | `processed_events` (migrations 0005 and 0006). | Unchanged and compatible. Consumers de-duplicate by `eventId`, so outbox re-publishes are harmless. |

## Tables

### `ingestion_events`

One row per accepted incoming event.

**`UNIQUE (merchant_id, source, external_id)`** is the durable identity:
- `source` is `api` or `razorpay_webhook`.
- `external_id` is the `Idempotency-Key`, the Razorpay payment id, or a legacy `eventId`.
- Without any key, a random `auto_…` id is used, so the event is always new.

The row stores:
- The original request (`request_payload`) and a hash of its business fields (`request_hash`).
- The resulting `event_id`, `transaction_id` and `customer_id`.
- `duplicate_count` and `last_duplicate_at`, which count duplicates detected by the database (not the Redis fast path).

The migration backfills `backfilled` rows for the 66 payments already ingested from per-merchant webhooks. It only inserts into the new table.

### `event_outbox`

One row per Kafka message:
- **`UNIQUE (topic, event_id)`**.
- `status` is `pending` or `published`.
- `attempts`, `next_attempt_at`, `locked_by`, `locked_until` and `last_error` support retries.

## Flow (`EventProducerService.ingestAndPublishPaymentFailure`)

1. **Redis fast path (optional):** a cached summary, with a matching request hash, means a duplicate. A miss or an expired key falls through to the database.
2. **One database transaction:**
   - Insert the identity row with `ON CONFLICT DO NOTHING`. A concurrent identical request blocks on the unique index until this transaction ends, then gets no row back, so it is a duplicate.
   - Find or create the customer, and insert the failed transaction.
   - Insert the Kafka message into the outbox.
3. **After commit:** cache the summary in Redis, then publish inline:
   - Success: mark the outbox row published. The response is `queued` (HTTP 200).
   - Failure: the row stays pending. The response is **`accepted`** (simulator: HTTP **202**). The relay publishes it.
4. **Duplicate:** returns the first request's `eventId` and `transactionId`. Nothing is stored or published.
   - With an HTTP `Idempotency-Key` reused for a different body, the response is **409 `IDEMPOTENCY_KEY_REUSED`**.
   - Internal callers keep the original contract: the same key is a duplicate, flagged `payloadMismatch`.
5. **Error:** nothing was stored, so the client may retry with the same key.

**Kafka `eventId`:** derived from the identity (`ingestion:<merchant>:<source>:<externalId>`, UUID v5 layout). It is the same for every retry, and different merchants never share it. A client-supplied id is never used directly, because consumers de-duplicate by `eventId`.

## Outbox relay (`kafka/outbox-relay.worker.js`)

**How it claims:** due pending rows, with `FOR UPDATE SKIP LOCKED` and a lease. Several relays never publish the same row at the same time.

**Grace period:** a fresh row is left alone for `OUTBOX_INLINE_GRACE_SECONDS`, so the inline publish normally does the job. A failed inline publish makes the row due at once.

**Retries:** exponential backoff (`OUTBOX_BACKOFF_BASE_SECONDS` × 2^(attempts−1), capped at `OUTBOX_BACKOFF_MAX_SECONDS`), until it succeeds. Nothing is dropped.

**Scope:** each relay handles only its own process's topics (`KAFKA_PAYMENT_TOPIC`, `KAFKA_OUTCOME_TOPIC`), so a dev backend never publishes a test run's messages.

**On by default** (`OUTBOX_RELAY_ENABLED`), and started by `server.js`.

**Delivery guarantee:** at least once. A message can be published twice, for example after a crash between publishing and marking it. Consumers de-duplicate by `eventId`.

**Metrics:**

| Metric | Labels |
|---|---|
| `ingestion_events_total` | `source`, `result`, `via` |
| `outbox_messages_published_total` | `kind`, `path` (`inline` or `relay`) |
| `outbox_publish_failures_total` | — |
| `outbox_pending_messages` | — |
| `outbox_oldest_pending_seconds` | — |
