-- Recovery guardrails (feature #15).
-- merchants.recovery_paused*: persistent merchant kill switch. DEFAULT false keeps every existing merchant's current behaviour.
-- transactions.last_recovery_attempt_at: when the last automated payment attempt was claimed; drives the retry cooldown.
ALTER TABLE "merchants" ADD COLUMN "recovery_paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "recovery_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "recovery_paused_by" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "recovery_paused_reason" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "last_recovery_attempt_at" timestamp with time zone;