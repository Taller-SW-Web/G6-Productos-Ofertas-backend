-- Compara el arbol de tablas H5 (incluye 8 schema_migrations por modulo)
-- observado el 29/11/2026 en Supabase. SOLO LECTURA.
\set ON_ERROR_STOP on
DO $check$
DECLARE
 e record;
 observed integer;
BEGIN
 IF current_database() <> 'g6_local' THEN RAISE EXCEPTION 'Verificacion solo en g6_local'; END IF;
 FOR e IN SELECT * FROM (VALUES
   ('catalog',19), ('taxonomy',14), ('pricing',9), ('price_audit',5),
   ('promotions',16), ('inventory',19), ('combos',7), ('bulk',13)
 ) AS v(schema_name,expected)
 LOOP
  SELECT count(*) INTO observed FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=e.schema_name AND c.relkind IN ('r','p');
  IF observed <> e.expected THEN
    RAISE EXCEPTION 'Esquema %: % tablas, esperado %',e.schema_name,observed,e.expected;
  END IF;
 END LOOP;
 IF (SELECT count(*) FROM g6_local.applied_migrations) <> 44 THEN
   RAISE EXCEPTION 'Migraciones fuente incompletas: % / 44',
      (SELECT count(*) FROM g6_local.applied_migrations);
 END IF;
 IF to_regclass('catalog.outbox_delivery') IS NULL
    OR to_regclass('catalog.bulk_retry_command_receipts') IS NULL
    OR to_regclass('catalog.bulk_retry_attempt_receipts') IS NULL
    OR to_regclass('taxonomy.outbox_delivery') IS NULL
    OR to_regclass('pricing.outbox_delivery') IS NULL
    OR to_regclass('promotions.h5_coupon_operations') IS NULL
    OR to_regclass('promotions.h5_coupon_outbox') IS NULL
    OR to_regclass('inventory.sku_lifecycle') IS NULL
    OR to_regclass('inventory.outbox_delivery') IS NULL
    OR to_regclass('bulk.outbox_delivery') IS NULL
    OR to_regclass('bulk.retry_commands') IS NULL
    OR to_regclass('combos.combo_creation_receipts') IS NULL
 THEN RAISE EXCEPTION 'Faltan objetos H5 obligatorios'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM information_schema.columns
   WHERE table_schema='catalog' AND table_name='outbox' AND column_name='delivery_transport'
 ) THEN RAISE EXCEPTION 'Catalog.outbox.delivery_transport ausente'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgrelid='catalog.outbox'::regclass AND tgname='tr_catalog_outbox_h5_delivery'
      AND NOT tgisinternal) THEN RAISE EXCEPTION 'Trigger H5 Catalog ausente'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgrelid='taxonomy.outbox'::regclass AND tgname='trg_taxonomy_catalog_h5'
      AND NOT tgisinternal) THEN RAISE EXCEPTION 'Trigger H5 Taxonomy ausente'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint
   WHERE conrelid='inventory.outbox_delivery'::regclass
     AND conname='ck_inventory_delivery_route'
     AND pg_get_constraintdef(oid) LIKE '%g6.bulk.from.inventory%') THEN
   RAISE EXCEPTION 'Ruta Inventory R10 ausente'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint
   WHERE conrelid='pricing.outbox_delivery'::regclass
     AND conname='ck_delivery_route'
     AND pg_get_constraintdef(oid) LIKE '%g6.bulk.from.pricing%') THEN
   RAISE EXCEPTION 'Ruta Pricing a Bulk ausente'; END IF;
 IF EXISTS (SELECT 1 FROM pg_constraint con
   JOIN pg_class src ON src.oid=con.conrelid
   JOIN pg_namespace ns ON ns.oid=src.relnamespace
   JOIN pg_class dst ON dst.oid=con.confrelid
   JOIN pg_namespace nt ON nt.oid=dst.relnamespace
   WHERE con.contype='f' AND ns.nspname IN
     ('catalog','taxonomy','pricing','price_audit','promotions','inventory','combos','bulk')
     AND nt.nspname<>ns.nspname) THEN
   RAISE EXCEPTION 'FK entre bounded contexts; aislamiento no conforme'; END IF;
END
$check$;

SELECT n.nspname AS schema,
       count(*) FILTER (WHERE c.relkind IN ('r','p')) AS tablas,
       count(*) FILTER (WHERE c.relkind='i') AS indices
  FROM pg_namespace n JOIN pg_class c ON c.relnamespace=n.oid
 WHERE n.nspname IN ('catalog','taxonomy','pricing','price_audit',
                      'promotions','inventory','combos','bulk')
 GROUP BY n.nspname ORDER BY n.nspname;
SELECT count(*) AS migraciones_aplicadas,
       count(DISTINCT source_repo || ':' || source_path) AS fuentes_unicas
 FROM g6_local.applied_migrations;
\echo 'VALIDACION ESTRUCTURAL G6 H5: PASS (aun falta probar HTTP/integracion y permisos por endpoint).'
