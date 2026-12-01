-- Bulk H6: fijar search_path en las cuatro funciones de bulk
-- e indexar la llave foránea fk_domain_attempts_command_attempt_id.
-- En Supabase ejecutar dentro de una transacción tras `SET LOCAL ROLE po_bulk_owner`.
DO $guard$
DECLARE target text;
BEGIN
  IF current_user <> 'po_bulk_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'bulk'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require bulk owner'; END IF;

  FOREACH target IN ARRAY ARRAY[
    'bulk.fn_protect_file_manifest_usage()',
    'bulk.fn_set_updated_at()',
    'bulk.fn_validate_batch_job_files()',
    'bulk.fn_validate_export_job_file()'
  ] LOOP
    IF to_regprocedure(target) IS NULL THEN
      RAISE EXCEPTION 'Missing expected Bulk function: %', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'bulk')
        AND NOT EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting LIKE 'search_path=%'
        )
    ) THEN RAISE EXCEPTION 'Function owner/configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

ALTER FUNCTION bulk.fn_protect_file_manifest_usage() SET search_path = pg_catalog, bulk;
ALTER FUNCTION bulk.fn_set_updated_at() SET search_path = pg_catalog, bulk;
ALTER FUNCTION bulk.fn_validate_batch_job_files() SET search_path = pg_catalog, bulk;
ALTER FUNCTION bulk.fn_validate_export_job_file() SET search_path = pg_catalog, bulk;

CREATE INDEX IF NOT EXISTS ix_domain_attempts_command_attempt_id
  ON bulk.domain_attempts (command_attempt_id);
