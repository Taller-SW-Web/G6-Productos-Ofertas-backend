-- Candidate only. Apply to disposable PostgreSQL before an authorized release.
-- Separate parent clock from legacy per-variant sku_version; no stock mutation.
BEGIN;
ALTER TABLE inventory.sku_lifecycle
  ADD COLUMN IF NOT EXISTS product_version bigint
  CHECK (product_version > 0);
COMMIT;
