-- Razorpay test-mode checkout (features #2 and #23).
-- razorpay_orders: every Razorpay order RecoverIQ creates, tied to its transaction / recovery case / recovery link.
--   The amount is copied from the transaction on the server; only a verified webhook marks an order paid.
-- razorpay_webhook_events: one row per processed webhook delivery (event-level idempotency).
-- New tables only; no existing table or row is changed.
CREATE TABLE "razorpay_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"razorpay_order_id" text NOT NULL,
	"merchant_id" text NOT NULL,
	"transaction_id" text NOT NULL,
	"decision_id" text,
	"recovery_link_id" text,
	"purpose" text NOT NULL,
	"amount" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"razorpay_payment_id" text,
	"checkout_verified_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"last_error" text,
	"outcome_published" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "razorpay_webhook_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"event" text NOT NULL,
	"merchant_id" text,
	"razorpay_order_id" text,
	"razorpay_payment_id" text,
	"result" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "razorpay_orders" ADD CONSTRAINT "razorpay_orders_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "razorpay_orders" ADD CONSTRAINT "razorpay_orders_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "razorpay_orders" ADD CONSTRAINT "razorpay_orders_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "razorpay_orders" ADD CONSTRAINT "razorpay_orders_recovery_link_id_recovery_links_id_fk" FOREIGN KEY ("recovery_link_id") REFERENCES "public"."recovery_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "razorpay_orders_order_id_unique" ON "razorpay_orders" USING btree ("razorpay_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "razorpay_orders_payment_id_unique" ON "razorpay_orders" USING btree ("razorpay_payment_id");--> statement-breakpoint
CREATE INDEX "razorpay_orders_transaction_idx" ON "razorpay_orders" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "razorpay_orders_link_idx" ON "razorpay_orders" USING btree ("recovery_link_id","status");