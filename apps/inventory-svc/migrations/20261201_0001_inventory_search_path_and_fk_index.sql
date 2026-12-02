-- Inventory H6: fijar search_path en las tres funciones de inventory
-- e indexar la llave foránea fk_threshold_override_location.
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
    IF to_regprocedure(target) IS NULL THEN
      RAISE EXCEPTION 'Missing expected Inventory function: %', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure(target)
        AND p.proowner = (SELECT nspowner FROM pg_namespace WHERE nspname = 'inventory')
        AND NOT EXISTS (
          SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
          WHERE setting LIKE 'search_path=%'
        )
    ) THEN RAISE EXCEPTION 'Function owner/configuration drift: %', target; END IF;
  END LOOP;
END
$guard$;

ALTER FUNCTION inventory.fn_no_double_terminal() SET search_path = pg_catalog, inventory;
ALTER FUNCTION inventory.fn_touch_updated_at() SET search_path = pg_catalog, inventory;
ALTER FUNCTION inventory.fn_traslado_terminal() SET search_path = pg_catalog, inventory;

CREATE INDEX IF NOT EXISTS ix_stock_threshold_override_location_id
  ON inventory.stock_threshold_override (location_id);
