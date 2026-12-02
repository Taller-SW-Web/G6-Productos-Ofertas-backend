-- Rollback de 20261201_0001: restaurar search_path y eliminar índice de FK en inventory.
-- En Supabase ejecutar dentro de una transacción tras `SET LOCAL ROLE po_inventory_owner`.
DO $guard$
DECLARE target text;
BEGIN
  IF current_user <> 'po_inventory_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'inventory'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN RAISE EXCEPTION 'Require inventory owner'; END IF;

  FOREACH target IN ARRAY ARRAY[
    'inventory.fn_no_double_terminal()',
    'inventory.fn_touch_updated_at()',
    'inventory.fn_traslado_terminal()'
  ] LOOP
    IF to_regprocedure(target) IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'inventory')
        AND EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting = 'search_path=pg_catalog, inventory'
        )
    ) THEN RAISE EXCEPTION 'Function configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

DROP INDEX IF EXISTS inventory.ix_stock_threshold_override_location_id;

ALTER FUNCTION inventory.fn_no_double_terminal() RESET search_path;
ALTER FUNCTION inventory.fn_touch_updated_at() RESET search_path;
ALTER FUNCTION inventory.fn_traslado_terminal() RESET search_path;
