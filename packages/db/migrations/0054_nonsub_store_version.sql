-- When the App Store signed a one-time purchase's stored state (as subscriptions.store_version since 0051): an older
-- notification or device copy, such as a ONE_TIME_CHARGE delivered after its REFUND, never replaces it. Existing rows stay
-- NULL and take the next version written.
ALTER TABLE "non_subscriptions" ADD COLUMN "store_version" timestamp with time zone;
