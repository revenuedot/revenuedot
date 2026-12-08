-- Events written without a dedup key take one now: sale events the live-insert trigger of 0051 left keyless (archive
-- restores, rows dated more than a day back), and the lifecycle events written before 0051 gave them keys. Rows are
-- only keyed, never deleted: of two rows that would take one key the oldest gets it and the other stays keyless.
-- Live writers wait while this runs, so no live event can take a key between the check below and this write.
LOCK TABLE "events" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- Sales, as the trigger keys them (services/events.ts saleEventKey): the first event of each sale whose key is free.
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
-- Lifecycle events, in the shape services/purchases.ts lifecycleKey gives them: `<type>:<store>:<chain>:<count>`, where
-- the chain is the subscription's store key (or ONCE:<store>:<transaction> for a one-time purchase) and REFUND names a
-- refund's CANCELLATION. A live request counts each state's changes from 0 since 0051 (subscriptions.*_flips), so the
-- events before it count back from -1 (the oldest is -N): they keep their order and never take a key a live request
-- can give. A repeat of the same change of the same period (same type, transaction and new product as the event before
-- it of its kind: two requests that announced one change) stays keyless. SUBSCRIPTION_EXTENDED has no count: its key is
-- the period's transaction and new end, exactly as a live request writes it. TRANSFER stays keyless: its payload does
-- not name the purchase it moved. An event whose purchase is not found, or is ambiguous, stays keyless.
UPDATE "events" AS e SET "dedup_key" = k."key"
FROM (
  WITH "ev" AS (
    SELECT x."id", x."project_id", x."type", x."created_at", x."payload"->'event' AS "p",
      CASE WHEN x."type" = 'CANCELLATION' AND x."payload"->'event'->>'cancel_reason' = 'CUSTOMER_SUPPORT' THEN 'REFUND' ELSE x."type" END AS "prefix"
    FROM "events" x
    WHERE x."dedup_key" IS NULL AND x."type" IN ('CANCELLATION', 'UNCANCELLATION', 'REFUND_REVERSED', 'BILLING_ISSUE', 'SUBSCRIPTION_PAUSED',
        'PRODUCT_CHANGE', 'PRICE_INCREASE_CONSENT_REQUIRED', 'PRICE_INCREASE_CONSENT_APPROVED', 'SUBSCRIPTION_EXTENDED')
      AND x."payload"->'event'->>'store' IS NOT NULL AND coalesce(x."payload"->'event'->>'transaction_id', '') <> ''
  ), "chains" AS (
    SELECT "project_id", upper("store") AS "store", coalesce("original_transaction_id", "store_key") AS "chain", min("store_key") AS "store_key", count(*) AS "n"
    FROM "subscriptions" GROUP BY 1, 2, 3
  ), "scoped" AS (
    SELECT ev.*,
      CASE WHEN o."id" IS NOT NULL THEN 'ONCE:' || (ev."p"->>'store') || ':' || o."store_transaction_id"
        WHEN c."n" = 1 THEN (ev."p"->>'store') || ':' || c."store_key" END AS "scope",
      CASE WHEN ev."type" = 'SUBSCRIPTION_EXTENDED' THEN 'extended'
        WHEN ev."prefix" IN ('REFUND', 'REFUND_REVERSED') THEN 'refund'
        WHEN o."id" IS NOT NULL THEN NULL
        WHEN ev."prefix" IN ('CANCELLATION', 'UNCANCELLATION') THEN 'unsubscribe'
        WHEN ev."prefix" LIKE 'PRICE_INCREASE_%' THEN 'price_increase'
        ELSE ev."prefix" END AS "grp"
    FROM "ev"
    LEFT JOIN "non_subscriptions" o ON o."project_id" = ev."project_id" AND upper(o."store") = ev."p"->>'store' AND o."store_transaction_id" = ev."p"->>'transaction_id'
    LEFT JOIN "chains" c ON o."id" IS NULL AND c."project_id" = ev."project_id" AND c."store" = ev."p"->>'store' AND c."chain" = ev."p"->>'original_transaction_id'
  ), "counted" AS (
    SELECT s.*,
      lag(s."prefix" || '|' || (s."p"->>'transaction_id') || '|' || coalesce(s."p"->>'new_product_id', '')) OVER (PARTITION BY s."project_id", s."scope", s."grp" ORDER BY s."created_at", s."id") AS "prev"
    FROM "scoped" s WHERE s."scope" IS NOT NULL AND s."grp" IS NOT NULL AND s."grp" <> 'extended'
  ), "changes" AS (
    SELECT c."id", c."project_id", c."prefix" || ':' || c."scope" || ':' ||
        (row_number() OVER (PARTITION BY c."project_id", c."scope", c."grp" ORDER BY c."created_at", c."id") - count(*) OVER (PARTITION BY c."project_id", c."scope", c."grp") - 1) AS "key",
      1 AS "n"
    FROM "counted" c
    WHERE c."prev" IS DISTINCT FROM c."prefix" || '|' || (c."p"->>'transaction_id') || '|' || coalesce(c."p"->>'new_product_id', '')
  ), "extended" AS (
    SELECT s."id", s."project_id", 'SUBSCRIPTION_EXTENDED:' || s."scope" || ':' || (s."p"->>'transaction_id') || ':' || coalesce(s."p"->>'expiration_at_ms', 'none') AS "key",
      row_number() OVER (PARTITION BY s."project_id", s."scope", s."p"->>'transaction_id', s."p"->>'expiration_at_ms' ORDER BY s."created_at", s."id") AS "n"
    FROM "scoped" s WHERE s."scope" IS NOT NULL AND s."grp" = 'extended'
  )
  SELECT "id", "project_id", "key", "n" FROM "changes" UNION ALL SELECT "id", "project_id", "key", "n" FROM "extended"
) AS k
WHERE e."id" = k."id" AND k."n" = 1
  AND NOT EXISTS (SELECT 1 FROM "events" t WHERE t."project_id" = k."project_id" AND t."dedup_key" = k."key");
