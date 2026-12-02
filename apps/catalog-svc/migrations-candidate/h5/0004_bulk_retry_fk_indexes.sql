-- Catalog H6: indexar las llaves foráneas compuestas de bulk_retry_attempt_receipts.
-- Ubicada en migrations-candidate/h5 para ejecutarse después de 0003_bulk_retry_receipts.sql.
DO $guard$
BEGIN
  IF current_user <> 'po_catalog_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'catalog'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require catalog owner'; END IF;

  IF to_regclass('catalog.bulk_retry_attempt_receipts') IS NULL THEN
    RAISE EXCEPTION 'Missing expected table: catalog.bulk_retry_attempt_receipts';
  END IF;
END
$guard$;

CREATE INDEX IF NOT EXISTS ix_catalog_bulk_retry_attempt_original
  ON catalog.bulk_retry_attempt_receipts (original_attempt_id, row_operation_id);

CREATE INDEX IF NOT EXISTS ix_catalog_bulk_retry_attempt_previous
  ON catalog.bulk_retry_attempt_receipts (previous_attempt_id, row_operation_id);
