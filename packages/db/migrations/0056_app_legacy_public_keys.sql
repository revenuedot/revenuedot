-- Earlier SDK keys that still authenticate (services/auth.ts appByPublicKey): issuing a new key or importing a shipped one
-- keeps the replaced key working for builds already in users' hands. The constant default adds the column without a rewrite.
ALTER TABLE "apps" ADD COLUMN "legacy_public_keys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "apps_legacy_public_keys" ON "apps" USING gin ("legacy_public_keys");
