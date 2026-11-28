-- 0007: durable API / webhook ingestion idempotency + transactional outbox (docs/ingestion-idempotency.md).
-- Additive only: two new tables. The backfill below only INSERTs into the new ingestion_events table;
-- no existing row is changed.
CREATE TABLE "event_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"kind" text NOT NULL,
	"event_id" text NOT NULL,
	"message_key" text,
	"payload" jsonb NOT NULL,
	"source" text,
	"merchant_id" text,
	"transaction_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "event_outbox_status_check" CHECK ("event_outbox"."status" IN ('pending', 'published')),
	CONSTRAINT "event_outbox_kind_check" CHECK ("event_outbox"."kind" IN ('payment_event', 'outcome_event'))
);
--> statement-breakpoint
CREATE TABLE "ingestion_events" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"event_id" text,
	"transaction_id" text,
	"customer_id" text,
	"request_hash" text,
	"request_payload" jsonb,
	"status" text NOT NULL,
	"duplicate_count" integer DEFAULT 0 NOT NULL,
	"last_duplicate_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingestion_events_status_check" CHECK ("ingestion_events"."status" IN ('accepted', 'backfilled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "event_outbox_topic_event_uidx" ON "event_outbox" USING btree ("topic","event_id");--> statement-breakpoint
CREATE INDEX "event_outbox_pending_idx" ON "event_outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_events_identity_uidx" ON "ingestion_events" USING btree ("merchant_id","source","external_id");--> statement-breakpoint
CREATE INDEX "ingestion_events_transaction_idx" ON "ingestion_events" USING btree ("transaction_id");
--> statement-breakpoint
-- Backfill: payment.failed events already ingested from per-merchant Razorpay webhooks (identified by
-- the Razorpay payment id they were de-duplicated on, previously only in Redis for 24h). Recording them
-- means a late redelivery of one of these payments cannot create a second payment record.
INSERT INTO "ingestion_events" ("id", "merchant_id", "source", "external_id", "transaction_id", "customer_id", "status", "request_payload", "created_at")
SELECT DISTINCT ON (t."merchant_id", t."metadata"->>'razorpayPaymentId')
       gen_random_uuid()::text, t."merchant_id", 'razorpay_webhook', t."metadata"->>'razorpayPaymentId', t."id", t."customer_id",
       'backfilled', jsonb_build_object('source', 'backfill_0007'), t."created_at"
  FROM "transactions" t
 WHERE COALESCE(t."metadata"->>'razorpayPaymentId', '') <> ''
   AND NOT EXISTS (SELECT 1 FROM "razorpay_orders" o WHERE o."transaction_id" = t."id")
 ORDER BY t."merchant_id", t."metadata"->>'razorpayPaymentId', t."created_at"
ON CONFLICT DO NOTHING;
