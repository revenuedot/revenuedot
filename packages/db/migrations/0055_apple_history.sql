-- Imports of an App Store app's notification history (services/apple-history.ts): one row per run, worked on by the cron a
-- page at a time. subscriptions.store_checked_at marks a chain the App Store reconcile read from Apple after its period ended
-- with no notification; the partial indexes find those candidates by period end and the periods a replay left pending,
-- and subscriptions_store_tx finds a chain by any of its transactions. Existing rows stay NULL.
CREATE TABLE "apple_history_imports" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"app_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text NOT NULL,
	"start_date" timestamp with time zone NOT NULL,
	"end_date" timestamp with time zone NOT NULL,
	"cursor" timestamp with time zone,
	"query_start" timestamp with time zone,
	"pagination_token" text,
	"pages" integer DEFAULT 0 NOT NULL,
	"notifications" integer DEFAULT 0 NOT NULL,
	"known" integer DEFAULT 0 NOT NULL,
	"created" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "store_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "apple_history_imports" ADD CONSTRAINT "apple_history_imports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_history_imports" ADD CONSTRAINT "apple_history_imports_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "apple_history_imports_due" ON "apple_history_imports" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "apple_history_imports_app" ON "apple_history_imports" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "subscriptions_apple_expiry" ON "subscriptions" USING btree ("expires_date") WHERE "subscriptions"."store" IN ('app_store', 'mac_app_store') AND "subscriptions"."is_sandbox" = false;--> statement-breakpoint
CREATE INDEX "subscriptions_store_tx" ON "subscriptions" USING btree ("project_id","store","store_transaction_id");--> statement-breakpoint
CREATE INDEX "subscriptions_replay_pending" ON "subscriptions" USING btree ("app_id") WHERE "subscriptions"."expired_event_at" = '1970-01-01T00:00:00Z'::timestamptz;