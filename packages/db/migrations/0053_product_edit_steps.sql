-- Product editor (issue #212): each App Store product's create and availability steps, so a commit reports them apart
-- from prices and a retry finishes the missing ones on the same product.
ALTER TABLE "product_edits" ADD COLUMN "steps" jsonb DEFAULT '{}'::jsonb NOT NULL;
