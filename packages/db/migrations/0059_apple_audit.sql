-- The daily App Store audit (services/apple-audit.ts, prd/apple-audit/PRD.md): apple_audit_runs (one per app per pass),
-- apple_audit_findings (each chain a pass found different from Apple, and whether healing fixed it) and apple_audit_days
-- (the verdict sent to the heartbeat monitor). subscriptions.billing_retry_ended_at tells an App Store chain Apple still
-- retries (billing retry) from one it gave up on (expired); existing rows stay NULL until the audit heals them from Apple.
-- subscriptions_original_tx finds a chain by its original transaction id.
CREATE TABLE "apple_audit_days" (
	"day" text PRIMARY KEY NOT NULL,
	"verdict" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "apple_audit_findings" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"project_id" text NOT NULL,
	"app_id" text NOT NULL,
	"original_transaction_id" text NOT NULL,
	"subscription_id" text,
	"kind" text NOT NULL,
	"apple_status" integer,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"remaining" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"healed" boolean DEFAULT false NOT NULL,
	"error" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "apple_audit_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"app_id" text NOT NULL,
	"day" text NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"phase" text DEFAULT 'history' NOT NULL,
	"cursor" text,
	"checked" integer DEFAULT 0 NOT NULL,
	"with_diffs" integer DEFAULT 0 NOT NULL,
	"healed" integer DEFAULT 0 NOT NULL,
	"remaining" integer DEFAULT 0 NOT NULL,
	"missing" integer DEFAULT 0 NOT NULL,
	"missing_healed" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"diffs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"apple_calls" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "billing_retry_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "apple_audit_findings" ADD CONSTRAINT "apple_audit_findings_run_id_apple_audit_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."apple_audit_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_audit_findings" ADD CONSTRAINT "apple_audit_findings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_audit_findings" ADD CONSTRAINT "apple_audit_findings_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_audit_runs" ADD CONSTRAINT "apple_audit_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_audit_runs" ADD CONSTRAINT "apple_audit_runs_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "apple_audit_findings_run" ON "apple_audit_findings" USING btree ("run_id","healed");--> statement-breakpoint
CREATE INDEX "apple_audit_findings_app" ON "apple_audit_findings" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "apple_audit_runs_app" ON "apple_audit_runs" USING btree ("app_id","day");--> statement-breakpoint
CREATE INDEX "apple_audit_runs_due" ON "apple_audit_runs" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "apple_audit_runs_daily" ON "apple_audit_runs" USING btree ("app_id","day") WHERE "apple_audit_runs"."trigger" = 'daily';--> statement-breakpoint
CREATE INDEX "subscriptions_original_tx" ON "subscriptions" USING btree ("project_id","store","original_transaction_id");