-- Rollback de 0007: restaurar las ocho funciones de taxonomy sin search_path fijo.
-- En Supabase ejecutar dentro de una transacción tras `SET LOCAL ROLE po_taxonomy_owner`.
DO $guard$
DECLARE target text;
BEGIN
  IF current_user <> 'po_taxonomy_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'taxonomy'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require taxonomy owner'; END IF;

  FOREACH target IN ARRAY ARRAY[
    'taxonomy.fn_bump_product_type_schema_version()',
    'taxonomy.fn_enforce_category_parent_rules()',
    'taxonomy.fn_enforce_characteristic_value_rules()',
    'taxonomy.fn_enforce_product_type_attribute_limit()',
    'taxonomy.fn_prevent_characteristic_type_change()',
    'taxonomy.fn_prevent_slug_history_mutation()',
    'taxonomy.fn_set_updated_at()',
    'taxonomy.fn_track_slug_history()'
  ] LOOP
    IF to_regprocedure(target) IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'taxonomy')
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting = 'search_path=pg_catalog, taxonomy'
        )
    ) THEN RAISE EXCEPTION 'Function configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

ALTER FUNCTION taxonomy.fn_bump_product_type_schema_version() RESET search_path;
ALTER FUNCTION taxonomy.fn_enforce_category_parent_rules() RESET search_path;
ALTER FUNCTION taxonomy.fn_enforce_characteristic_value_rules() RESET search_path;
ALTER FUNCTION taxonomy.fn_enforce_product_type_attribute_limit() RESET search_path;
ALTER FUNCTION taxonomy.fn_prevent_characteristic_type_change() RESET search_path;
ALTER FUNCTION taxonomy.fn_prevent_slug_history_mutation() RESET search_path;
ALTER FUNCTION taxonomy.fn_set_updated_at() RESET search_path;
ALTER FUNCTION taxonomy.fn_track_slug_history() RESET search_path;
