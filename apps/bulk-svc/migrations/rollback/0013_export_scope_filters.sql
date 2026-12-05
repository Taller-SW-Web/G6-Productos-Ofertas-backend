-- Rollback de 0013: eliminar alcance y filtros en bulk.export_jobs.
-- En Supabase ejecutar dentro de una transacción tras `SET LOCAL ROLE po_bulk_owner`.
DO $guard$
BEGIN
  IF current_user <> 'po_bulk_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'bulk'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require bulk owner'; END IF;
END
$guard$;

ALTER TABLE bulk.export_jobs
  DROP CONSTRAINT IF EXISTS chk_export_jobs_scope;

ALTER TABLE bulk.export_jobs
  DROP COLUMN IF EXISTS filters;

ALTER TABLE bulk.export_jobs
  DROP COLUMN IF EXISTS scope;
