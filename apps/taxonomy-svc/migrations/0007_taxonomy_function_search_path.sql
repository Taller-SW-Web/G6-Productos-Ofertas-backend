-- Taxonomy H6: fijar search_path en las ocho funciones del esquema taxonomy
-- sin alterar propietarios, permisos ni cuerpos.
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
    IF to_regprocedure(target) IS NULL THEN
      RAISE EXCEPTION 'Missing expected Taxonomy function: %', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'taxonomy')
        AND NOT EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting LIKE 'search_path=%'
        )
    ) THEN RAISE EXCEPTION 'Function owner/configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

ALTER FUNCTION taxonomy.fn_bump_product_type_schema_version() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_enforce_category_parent_rules() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_enforce_characteristic_value_rules() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_enforce_product_type_attribute_limit() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_prevent_characteristic_type_change() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_prevent_slug_history_mutation() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_set_updated_at() SET search_path = pg_catalog, taxonomy;
ALTER FUNCTION taxonomy.fn_track_slug_history() SET search_path = pg_catalog, taxonomy;
