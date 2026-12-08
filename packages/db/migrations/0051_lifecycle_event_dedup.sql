ALTER TABLE "non_subscriptions" ADD COLUMN "refund_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "non_subscriptions" ADD COLUMN "owner_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "store_version" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "unsubscribe_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "billing_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "refund_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pause_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "product_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "price_increase_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "owner_flips" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "occurrence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The wider key first, so the table is never without one: every existing row keeps occurrence 0.
CREATE UNIQUE INDEX "transactions_store_tx_occurrence" ON "transactions" USING btree ("project_id","store","store_transaction_id","kind","occurrence");--> statement-breakpoint
DROP INDEX "transactions_store_tx";--> statement-breakpoint
-- Sale events a server without the key wrote since migration 0050 (a deploy window) take it now, as 0050 did: the first
-- event of each sale whose key is still free; a duplicate of a keyed sale stays as it was.
UPDATE "events" AS e SET "dedup_key" = k."key"
FROM (
  SELECT "id", "project_id", "type" || ':' || ("payload"->'event'->>'store') || ':' || ("payload"->'event'->>'transaction_id') AS "key",
    row_number() OVER (PARTITION BY "project_id", "type", "payload"->'event'->>'store', "payload"->'event'->>'transaction_id' ORDER BY "created_at", "id") AS "n"
  FROM "events"
  WHERE "dedup_key" IS NULL AND "type" IN ('INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE')
    AND "payload"->'event'->>'store' IS NOT NULL AND coalesce("payload"->'event'->>'transaction_id', '') <> ''
) AS k
WHERE e."id" = k."id" AND k."n" = 1
  AND NOT EXISTS (SELECT 1 FROM "events" t WHERE t."project_id" = k."project_id" AND t."dedup_key" = k."key");--> statement-breakpoint
-- From now on the database fills the key of a live sale event written without one (a server from before 0050 still
-- running during a deploy), so a second copy of that sale is refused by the unique index. History written later with an
-- old timestamp (archive restores, imports) keeps what it carries.
CREATE OR REPLACE FUNCTION "events_sale_dedup_key"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dedup_key" IS NULL AND NEW."type" IN ('INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE')
    AND NEW."payload"->'event'->>'store' IS NOT NULL AND coalesce(NEW."payload"->'event'->>'transaction_id', '') <> ''
    AND NEW."created_at" >= now() - interval '1 day' THEN
    NEW."dedup_key" := NEW."type" || ':' || (NEW."payload"->'event'->>'store') || ':' || (NEW."payload"->'event'->>'transaction_id');
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "events_sale_dedup_key" ON "events";--> statement-breakpoint
CREATE TRIGGER "events_sale_dedup_key" BEFORE INSERT ON "events" FOR EACH ROW EXECUTE FUNCTION "events_sale_dedup_key"();
