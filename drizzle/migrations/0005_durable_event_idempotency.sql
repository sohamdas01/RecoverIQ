CREATE TABLE "processed_events" (
	"consumer" text NOT NULL,
	"event_id" text NOT NULL,
	"status" text NOT NULL,
	"topic" text,
	"partition" integer,
	"kafka_offset" text,
	"consumer_group" text,
	"transaction_id" text,
	"merchant_id" text,
	"original_event_id" text,
	"replayed_from_dlq_id" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"result" jsonb,
	"lease_expires_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_events_pkey" PRIMARY KEY("consumer","event_id"),
	CONSTRAINT "processed_events_status_check" CHECK ("processed_events"."status" IN ('processing', 'completed', 'dead_lettered', 'failed'))
);
--> statement-breakpoint
CREATE INDEX "processed_events_transaction_idx" ON "processed_events" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "processed_events_original_event_idx" ON "processed_events" USING btree ("original_event_id");--> statement-breakpoint
CREATE INDEX "processed_events_status_idx" ON "processed_events" USING btree ("status","lease_expires_at");--> statement-breakpoint
-- Backfill (INSERT into the new table only; no existing row is read-modified): mark every event that the
-- existing audit trail shows as already processed, so an offset reset or a new consumer group after this
-- deployment cannot re-run history. ON CONFLICT DO NOTHING keeps it re-runnable.
INSERT INTO "processed_events" ("consumer", "event_id", "status", "transaction_id", "merchant_id", "result", "first_seen_at", "completed_at", "updated_at")
SELECT DISTINCT ON (src.event_id) 'recovery_pipeline', src.event_id, 'completed', src.transaction_id, t.merchant_id,
       jsonb_build_object('source', 'backfill_0005', 'evidence', src.evidence), src.seen_at, src.seen_at, now()
  FROM (
    SELECT d.agent_analyst_response->'lineage'->>'originalEventId' AS event_id, d.transaction_id, d.created_at AS seen_at, 'decision_lineage' AS evidence
      FROM "decisions" d
     WHERE d.agent_analyst_response->'lineage'->>'originalEventId' IS NOT NULL
    UNION ALL
    SELECT m.details->>'originalEventId', m.transaction_id, m.created_at, 'recovery_received'
      FROM "messages" m
     WHERE m.event_taken = 'recovery_received' AND m.details->>'originalEventId' IS NOT NULL
  ) src
  JOIN "transactions" t ON t.id = src.transaction_id
 ORDER BY src.event_id, src.seen_at
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "processed_events" ("consumer", "event_id", "status", "transaction_id", "merchant_id", "result", "first_seen_at", "completed_at", "updated_at")
SELECT DISTINCT ON (src.event_id) 'outcome_reconciler', src.event_id, 'completed', src.transaction_id, t.merchant_id,
       jsonb_build_object('source', 'backfill_0005', 'evidence', src.evidence), src.seen_at, src.seen_at, now()
  FROM (
    SELECT m.details->>'outcomeEventId' AS event_id, m.transaction_id, m.created_at AS seen_at, 'reconciliation_audit' AS evidence
      FROM "messages" m
     WHERE m.details->>'outcomeEventId' IS NOT NULL AND m.channel IN ('system_reconciliation', 'email')
    UNION ALL
    SELECT a.result->>'outcomeEventId', d.transaction_id, a.executed_at, 'action_result'
      FROM "actions" a JOIN "decisions" d ON d.id = a.decision_id
     WHERE a.result->>'outcomeEventId' IS NOT NULL
  ) src
  JOIN "transactions" t ON t.id = src.transaction_id
 ORDER BY src.event_id, src.seen_at
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "processed_events" ("consumer", "event_id", "status", "transaction_id", "merchant_id", "original_event_id", "result", "first_seen_at", "completed_at", "updated_at")
SELECT DISTINCT ON (m.details->>'dlqEventId') 'dlq_replay', m.details->>'dlqEventId', 'completed', m.transaction_id, t.merchant_id, m.details->>'originalEventId',
       jsonb_build_object('source', 'backfill_0005', 'replayEventId', m.details->>'replayEventId', 'replayedBy', m.details->>'replayedBy'), m.created_at, m.created_at, now()
  FROM "messages" m JOIN "transactions" t ON t.id = m.transaction_id
 WHERE m.event_taken = 'event_replayed' AND m.details->>'dlqEventId' IS NOT NULL
 ORDER BY m.details->>'dlqEventId', m.created_at
ON CONFLICT DO NOTHING;
