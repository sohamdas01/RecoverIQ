-- 0006: safe recovery of expired event-processing leases (docs/kafka-idempotency.md).
-- Additive only: three nullable columns, the status CHECK widened by one value
-- ('reconciliation_required'), and a partial unique index that only covers decisions stamped with
-- lineage.pipelineEventId (written by new code only, so no existing row is indexed). No data changes.
ALTER TABLE "processed_events" DROP CONSTRAINT "processed_events_status_check";--> statement-breakpoint
ALTER TABLE "processed_events" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "processed_events" ADD COLUMN "claimed_by" text;--> statement-breakpoint
ALTER TABLE "processed_events" ADD COLUMN "last_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_pipeline_event_uidx" ON "decisions" USING btree (("agent_analyst_response" -> 'lineage' ->> 'pipelineEventId')) WHERE ("decisions"."agent_analyst_response" -> 'lineage' ->> 'pipelineEventId') IS NOT NULL;--> statement-breakpoint
ALTER TABLE "processed_events" ADD CONSTRAINT "processed_events_status_check" CHECK ("processed_events"."status" IN ('processing', 'completed', 'dead_lettered', 'failed', 'reconciliation_required'));