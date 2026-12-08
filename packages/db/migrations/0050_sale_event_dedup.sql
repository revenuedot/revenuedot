ALTER TABLE "events" ADD COLUMN "dedup_key" text;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "price_tax" double precision;--> statement-breakpoint
-- Existing sale events take their key (services/events.ts saleEventKey); where a race recorded one sale twice, only the
-- first event gets it, so the unique index below can be built and the duplicates stay as they were.
UPDATE "events" AS e SET "dedup_key" = k."key"
FROM (
  SELECT "id", "type" || ':' || ("payload"->'event'->>'store') || ':' || ("payload"->'event'->>'transaction_id') AS "key",
    row_number() OVER (PARTITION BY "project_id", "type", "payload"->'event'->>'store', "payload"->'event'->>'transaction_id' ORDER BY "created_at", "id") AS "n"
  FROM "events"
  WHERE "type" IN ('INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE')
    AND "payload"->'event'->>'store' IS NOT NULL AND "payload"->'event'->>'transaction_id' IS NOT NULL
) AS k
WHERE e."id" = k."id" AND k."n" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX "events_dedup" ON "events" USING btree ("project_id","dedup_key") WHERE "events"."dedup_key" IS NOT NULL;
