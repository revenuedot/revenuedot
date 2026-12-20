-- Family Sharing copies booked before family copies were written at $0 (#234, 2026-12-20) carry the organizer's price in
-- the sales ledger: a history replay that ran earlier that day booked them, and Apple's REVOKE of a shared copy reversed
-- that price as a refund (SkyBlueVPN: 550 sales and 109 refunds/reversals, verified FAMILY_SHARED against Apple). The
-- member paid nothing, so these rows are $0, as rows written since are. Selection, as the metrics' family filter
-- (routes/v2/metrics.ts withoutFamily): a sale of a customer's family-shared product while that copy ran, unless a sale
-- event names it the customer's own purchase or a purchased chain of theirs covers it; also any sale its own sale event names
-- a family share (a copy crossgraded to another product, which the chain's current product no longer matches); its refund
-- and reversal rows go with it (same store transaction). One-time purchases marked FAMILY_SHARED (0057) too. Only amounts change: no event, webhook
-- or integration delivery. Idempotent: a row already at $0 is left alone.
WITH copies AS (
  SELECT s.project_id, s.customer_id, s.store, s.product_identifier, s.is_sandbox, s.original_purchase_date AS f,
         LEAST(COALESCE(s.expires_date, 'infinity'::timestamptz), COALESCE(s.refunded_at, 'infinity'::timestamptz)) AS t
  FROM subscriptions s WHERE s.ownership_type = 'FAMILY_SHARED'
), family_sales AS (
  SELECT t.project_id, t.store, t.store_transaction_id FROM transactions t
  WHERE t.kind IN ('purchase', 'renewal', 'trial')
    AND EXISTS (SELECT 1 FROM copies c WHERE c.project_id = t.project_id AND c.customer_id = t.customer_id AND c.store = t.store
                AND c.product_identifier = t.product_identifier AND c.is_sandbox = t.is_sandbox AND t.purchased_at >= c.f AND t.purchased_at < c.t)
    AND NOT EXISTS (SELECT 1 FROM events e WHERE e.customer_id = t.customer_id AND e.type IN ('INITIAL_PURCHASE', 'RENEWAL')
                    AND e.payload->'event'->>'transaction_id' = t.store_transaction_id AND e.payload->'event'->>'is_family_share' = 'false')
    AND NOT EXISTS (SELECT 1 FROM subscriptions o WHERE o.customer_id = t.customer_id AND o.store = t.store AND o.product_identifier = t.product_identifier
                    AND o.ownership_type <> 'FAMILY_SHARED' AND t.purchased_at >= o.original_purchase_date AND t.purchased_at < COALESCE(o.expires_date, 'infinity'::timestamptz))
  UNION
  SELECT t.project_id, t.store, t.store_transaction_id FROM events e
  JOIN transactions t ON t.project_id = e.project_id AND t.store_transaction_id = e.payload->'event'->>'transaction_id' AND t.kind IN ('purchase', 'renewal', 'trial')
  WHERE e.type IN ('INITIAL_PURCHASE', 'RENEWAL') AND e.payload->'event'->>'is_family_share' = 'true'
  UNION
  SELECT n.project_id, n.store, n.store_transaction_id FROM non_subscriptions n WHERE n.ownership_type = 'FAMILY_SHARED'
)
UPDATE transactions AS t SET revenue_usd = 0,
  price_amount = CASE WHEN t.price_amount IS NULL THEN NULL ELSE 0 END,
  tax_amount = CASE WHEN t.tax_amount IS NULL THEN NULL ELSE 0 END
FROM family_sales f
WHERE t.project_id = f.project_id AND t.store = f.store AND t.store_transaction_id = f.store_transaction_id
  AND t.kind IN ('purchase', 'renewal', 'trial', 'one_time', 'refund', 'refund_reversal')
  AND (t.revenue_usd <> 0 OR COALESCE(t.price_amount, 0) <> 0 OR COALESCE(t.tax_amount, 0) <> 0);
--> statement-breakpoint
-- Their events (recorded quietly by the replay, never delivered) say $0 too, as events written since do. Events any webhook
-- or integration received keep the payload that went out.
UPDATE events AS e SET payload = jsonb_set(
    CASE WHEN e.payload->'event' ? 'price_in_purchased_currency' THEN jsonb_set(e.payload, '{event,price_in_purchased_currency}', '0'::jsonb) ELSE e.payload END,
    '{event,price}', '0'::jsonb)
WHERE e.payload->'event'->>'is_family_share' = 'true'
  AND jsonb_typeof(e.payload->'event'->'price') = 'number' AND (e.payload->'event'->>'price')::numeric <> 0
  AND NOT EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.event_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM integration_deliveries i WHERE i.event_id = e.id);
