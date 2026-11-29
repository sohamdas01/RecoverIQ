-- Delayed retry scheduler (feature #19).
-- A successful schedule_retry action row is the durable job: scheduled_for is when it is due (UTC),
-- job_status tracks scheduled -> processing -> executed | blocked | skipped | failed, and the job_lock_* lease
-- lets several workers share the queue and recover jobs from a crashed worker. Existing rows get job_status NULL,
-- so historical schedule_retry actions are NOT turned into jobs.
ALTER TABLE "actions" ADD COLUMN "scheduled_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_status" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_locked_by" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_locked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_last_error" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "job_result" jsonb;--> statement-breakpoint
CREATE INDEX "actions_job_due_idx" ON "actions" USING btree ("job_status","scheduled_for");