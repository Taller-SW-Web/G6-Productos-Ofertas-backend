-- Bulk H6: persistir alcance y filtros opcionales en export_jobs (G6-05).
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
  ADD COLUMN IF NOT EXISTS scope text NULL;

ALTER TABLE bulk.export_jobs
  ADD COLUMN IF NOT EXISTS filters jsonb NULL;

DO $chk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_export_jobs_scope'
      AND conrelid = 'bulk.export_jobs'::regclass
  ) THEN
    ALTER TABLE bulk.export_jobs
      ADD CONSTRAINT chk_export_jobs_scope
      CHECK (
        scope IS NULL
        OR scope IN ('RESULTADOS_FILTRADOS', 'CATALOGO_COMPLETO_AUTORIZADO')
      );
  END IF;
END
$chk$;
