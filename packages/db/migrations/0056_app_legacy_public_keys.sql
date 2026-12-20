-- Earlier SDK keys that still authenticate (services/auth.ts appByPublicKey): issuing a new key or importing a shipped one
-- keeps the replaced key working for builds already in users' hands. The constant default adds the column without a rewrite.
ALTER TABLE "apps" ADD COLUMN "legacy_public_keys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "apps_legacy_public_keys" ON "apps" USING gin ("legacy_public_keys");
--> statement-breakpoint
-- One SDK key, current or legacy, belongs to one app on the whole server, whatever writes the row (the key routes, an
-- archive move). The unique index covers current keys only; this covers the rest, using that index and the GIN index.
CREATE OR REPLACE FUNCTION "apps_sdk_keys_unique"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "apps" a WHERE a."id" <> NEW."id" AND (
      a."public_key" = ANY(NEW."legacy_public_keys")
      OR a."legacy_public_keys" && (ARRAY[NEW."public_key"] || NEW."legacy_public_keys"))) THEN
    RAISE EXCEPTION 'An SDK key of app % is already used by another app.', NEW."id" USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "apps_sdk_keys_unique" ON "apps";--> statement-breakpoint
CREATE TRIGGER "apps_sdk_keys_unique" BEFORE INSERT OR UPDATE OF "public_key", "legacy_public_keys" ON "apps" FOR EACH ROW EXECUTE FUNCTION "apps_sdk_keys_unique"();
