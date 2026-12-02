-- Rollback de 0004: eliminar índices de llaves foráneas en bulk_retry_attempt_receipts.
DO $guard$
BEGIN
  IF current_user <> 'po_catalog_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'catalog'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require catalog owner'; END IF;
END
$guard$;

DROP INDEX IF EXISTS catalog.ix_catalog_bulk_retry_attempt_original;
DROP INDEX IF EXISTS catalog.ix_catalog_bulk_retry_attempt_previous;
