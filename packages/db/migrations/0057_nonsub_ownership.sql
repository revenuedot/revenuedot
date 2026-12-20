-- A family member's copy of an App Store non-consumable (FAMILY_SHARED) is a $0 sale, as for subscriptions since #234: the
-- v2 purchases API shows it with ownership family_shared and $0 revenue. Existing rows are PURCHASED (none in production was
-- a family share on 2026-12-20). A constant default: no table rewrite.
ALTER TABLE "non_subscriptions" ADD COLUMN "ownership_type" text DEFAULT 'PURCHASED' NOT NULL;
