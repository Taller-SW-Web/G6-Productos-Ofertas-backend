-- Rollback de 0010: restaurar search_path y eliminar índice de FK en bulk.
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
    IF to_regprocedure(target) IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'bulk')
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting = 'search_path=pg_catalog, bulk'
        )
    ) THEN RAISE EXCEPTION 'Function configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

DROP INDEX IF EXISTS bulk.ix_domain_attempts_command_attempt_id;

ALTER FUNCTION bulk.fn_protect_file_manifest_usage() RESET search_path;
ALTER FUNCTION bulk.fn_set_updated_at() RESET search_path;
ALTER FUNCTION bulk.fn_validate_batch_job_files() RESET search_path;
ALTER FUNCTION bulk.fn_validate_export_job_file() RESET search_path;
