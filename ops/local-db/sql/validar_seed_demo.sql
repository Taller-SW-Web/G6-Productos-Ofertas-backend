-- Solo lectura. Verificacion de datos del seed local G6 H5.
\set ON_ERROR_STOP on
DO $verify$
DECLARE n int;
BEGIN
 IF current_database() <> 'g6_local' THEN RAISE EXCEPTION 'VALIDACION SOLO g6_local'; END IF;
 IF (SELECT count(*) FROM catalog.products) <> 16 OR (SELECT count(*) FROM catalog.variants) <> 5 THEN
   RAISE EXCEPTION 'Seed Catalog incompleto';
 END IF;
 IF (SELECT count(*) FROM catalog.products WHERE estado='ACTIVO') <> 11
    OR (SELECT count(*) FROM catalog.products WHERE estado='INACTIVO') <> 4
    OR (SELECT count(*) FROM catalog.products WHERE estado='BORRADOR') <> 1 THEN
   RAISE EXCEPTION 'Estados Catalog no conformes';
 END IF;
 IF (SELECT count(*) FROM pricing.prices) < 45 OR (SELECT count(*) FROM pricing.price_validities) < 45 THEN
   RAISE EXCEPTION 'Pricing sin cobertura suficiente';
 END IF;
 IF (SELECT count(*) FROM inventory.stock_balance) < 25
    OR (SELECT count(*) FROM inventory.reservations) <> 5
    OR (SELECT count(*) FROM inventory.inventory_operations) <> 11
    OR (SELECT count(*) FROM inventory.kardex) < 4 THEN
   RAISE EXCEPTION 'Inventory sin movimientos o saldos completos';
 END IF;
 IF (SELECT count(*) FROM promotions.promotions) <> 5
    OR (SELECT count(*) FROM promotions.coupon_uses) <> 3
    OR (SELECT count(*) FROM promotions.recommendation_rules) <> 3 THEN
   RAISE EXCEPTION 'Promotions incompleto';
 END IF;
 IF (SELECT count(*) FROM promotions.coupon_uses WHERE restored_at IS NOT NULL) <> 1
    OR (SELECT count(*) FROM promotions.coupon_command_receipts WHERE status='COMPLETED') <> 1
    OR (SELECT count(*) FROM promotions.coupon_command_receipts WHERE status='REJECTED') <> 1
    OR (SELECT count(*) FROM promotions.h5_coupon_operations WHERE status='COMPLETED') <> 1 THEN
   RAISE EXCEPTION 'Historial de cupones consumidos/restaurados/rechazados incompleto';
 END IF;
 IF (SELECT count(*) FROM combos.combos) <> 3 OR
    EXISTS(SELECT 1 FROM combos.combos c LEFT JOIN combos.combo_items i ON c.id=i.combo_id
           GROUP BY c.id HAVING count(i.id)<2) THEN
   RAISE EXCEPTION 'Combos con componentes insuficientes';
 END IF;
 IF (SELECT count(*) FROM bulk.batch_jobs) <> 2 OR
    (SELECT count(*) FROM bulk.batch_rows) <> 5 OR
    (SELECT count(*) FROM bulk.retry_commands) <> 1 OR
    (SELECT count(*) FROM catalog.bulk_retry_attempt_receipts) <> 2 THEN
   RAISE EXCEPTION 'Bulk/H5 retry incompleto';
 END IF;
 IF (SELECT count(*) FROM price_audit.price_audit_log) <> 5 THEN
   RAISE EXCEPTION 'Historial de auditoria de precios incompleto';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM inventory.stock_balance WHERE available=0)
    OR NOT EXISTS(SELECT 1 FROM inventory.stock_balance WHERE available>0)
    OR NOT EXISTS(SELECT 1 FROM inventory.stock_balance WHERE blocked>0)
    OR NOT EXISTS(SELECT 1 FROM inventory.stock_balance WHERE reserved>0) THEN
   RAISE EXCEPTION 'Faltan escenarios de stock: cero/positivo/bloqueado/reservado';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM inventory.inventory_operations WHERE status='RECHAZADO')
    OR NOT EXISTS(SELECT 1 FROM inventory.inventory_operations WHERE status='REQUIRES_REVIEW') THEN
   RAISE EXCEPTION 'Faltan casos historicos de error/reconciliacion';
 END IF;
 IF EXISTS(SELECT 1 FROM pricing.prices p WHERE NOT EXISTS(
    SELECT 1 FROM pricing.price_validities v WHERE v.price_id=p.id AND v.price_version=p.price_version)) THEN
   RAISE EXCEPTION 'Precio sin vigencia vigente versionada';
 END IF;
 IF EXISTS(SELECT 1 FROM inventory.stock_balance WHERE available<>(on_hand-reserved-blocked)) THEN
   RAISE EXCEPTION 'Saldo inconsistente';
 END IF;
 IF EXISTS (
   SELECT 1 FROM inventory.outbox o
   WHERE o.event_type='inventory.stock.changed'
     AND (NOT (o.payload ?& ARRAY['message_id','schema_version','occurred_at','correlation_id','producer','kind','name','data'])
       OR o.payload->>'message_id'<>o.event_id::text
       OR o.payload->>'schema_version'<>'2'
       OR o.payload->>'correlation_id'<>o.correlation_id::text
       OR o.payload->>'producer'<>'inventory-svc'
       OR o.payload->>'kind'<>'event'
       OR o.payload->>'name'<>'inventory.stock.changed'
       OR NOT ((o.payload->'data') ?& ARRAY['sku','location_id','on_hand','reserved','blocked','available','estado','stock_version','updated_at']))
 ) THEN RAISE EXCEPTION 'Envelope inventory.stock.changed no cumple AsyncAPI'; END IF;
 IF EXISTS (
   SELECT 1 FROM inventory.outbox o
   JOIN inventory.stock_balance b ON b.sku_id=o.payload#>>'{data,sku}'
     AND b.location_id=(o.payload#>>'{data,location_id}')::uuid
   JOIN inventory.dashboard_projection dp USING(sku_id,location_id)
   WHERE o.event_type='inventory.stock.changed'
     AND ((o.payload#>>'{data,on_hand}')::integer<>b.on_hand
       OR (o.payload#>>'{data,reserved}')::integer<>b.reserved
       OR (o.payload#>>'{data,blocked}')::integer<>b.blocked
       OR (o.payload#>>'{data,available}')::integer<>b.available
       OR o.payload#>>'{data,estado}'<>dp.status::text
       OR (o.payload#>>'{data,stock_version}')::integer<>b.stock_version)
 ) THEN RAISE EXCEPTION 'Snapshot del evento Inventory no coincide con el saldo persistido'; END IF;
 IF EXISTS (
   SELECT 1 FROM taxonomy.outbox o
   LEFT JOIN catalog.inbox i ON i.message_id=o.message_id
   WHERE o.event_name='taxonomy.category.updated'
     AND (NOT (o.payload ?& ARRAY['message_id','schema_version','occurred_at','correlation_id','producer','kind','name','data'])
       OR o.payload->>'message_id'<>o.message_id::text
       OR o.payload->>'producer'<>'taxonomy-svc'
       OR o.payload->>'kind'<>'event'
       OR o.payload->>'name'<>'taxonomy.category.updated'
       OR i.message_id IS NULL OR i.result<>'COMPLETED' OR i.payload<>o.payload)
 ) THEN RAISE EXCEPTION 'Evento Taxonomy/Inbox Catalog incoherente'; END IF;
 IF EXISTS (
   SELECT 1 FROM pricing.outbox o
   LEFT JOIN pricing.outbox_delivery d ON d.message_id=o.message_id
   LEFT JOIN price_audit.inbox i ON i.message_id=o.message_id
   WHERE o.event_name='pricing.price.changed'
     AND (d.message_id IS NULL OR d.sent_at IS NULL OR i.message_id IS NULL
       OR i.result<>'PROCESSED' OR i.payload<>o.payload OR i.correlation_id<>o.correlation_id)
 ) THEN RAISE EXCEPTION 'Evento Pricing/entrega H5/Inbox Price Audit incoherente'; END IF;
 IF EXISTS (
   SELECT 1 FROM inventory.outbox o
   LEFT JOIN inventory.outbox_delivery d ON d.message_id=o.event_id
   LEFT JOIN combos.inbox i ON i.message_id=o.event_id::text
   WHERE o.event_type='inventory.stock.changed'
     AND (d.message_id IS NULL OR d.sent_at IS NULL OR i.message_id IS NULL
       OR i.result<>'PROCESSED' OR i.payload<>o.payload OR i.correlation_id<>o.correlation_id::text)
 ) THEN RAISE EXCEPTION 'Evento Inventory/entrega H5/Inbox Combos incoherente'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM pricing.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM promotions.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM bulk.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM taxonomy.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM combos.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM inventory.outbox WHERE status<>'PUBLISHED')
    OR EXISTS(SELECT 1 FROM promotions.h5_coupon_outbox WHERE sent_at IS NULL)
    OR EXISTS(SELECT 1 FROM catalog.outbox_delivery WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM taxonomy.outbox_delivery WHERE sent_at IS NULL)
    OR EXISTS(SELECT 1 FROM pricing.outbox_delivery WHERE sent_at IS NULL)
    OR EXISTS(SELECT 1 FROM inventory.outbox_delivery WHERE sent_at IS NULL)
    OR EXISTS(SELECT 1 FROM bulk.outbox_delivery WHERE published_at IS NULL)
 THEN RAISE EXCEPTION 'Mensajes del seed pendientes de despacho'; END IF;
 IF (SELECT count(*) FROM catalog.outbox_delivery)<>8
    OR (SELECT count(*) FROM taxonomy.outbox_delivery)<>1
    OR (SELECT count(*) FROM pricing.outbox_delivery)<>5
    OR (SELECT count(*) FROM inventory.outbox_delivery)<>2
    OR (SELECT count(*) FROM bulk.outbox_delivery)<>0 THEN
   RAISE EXCEPTION 'Conteos de entrega H5 no corresponden a los escenarios del seed';
 END IF;
 SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
 WHERE s.nspname IN('catalog','taxonomy','pricing','price_audit','promotions','inventory','combos','bulk') AND c.relkind IN ('r','p');
 IF n<>102 THEN RAISE EXCEPTION 'Seed modifico el numero de tablas de negocio'; END IF;
END $verify$;
SELECT 'Catalog activos' indicador,count(*) valor FROM catalog.products WHERE estado='ACTIVO'
UNION ALL SELECT 'Catalog inactivos',count(*) FROM catalog.products WHERE estado='INACTIVO'
UNION ALL SELECT 'Variantes',count(*) FROM catalog.variants
UNION ALL SELECT 'Precios',count(*) FROM pricing.prices
UNION ALL SELECT 'Historico de vigencias',count(*) FROM pricing.price_validities
UNION ALL SELECT 'Balances inventario',count(*) FROM inventory.stock_balance
UNION ALL SELECT 'Operaciones inventario',count(*) FROM inventory.inventory_operations
UNION ALL SELECT 'Reservas',count(*) FROM inventory.reservations
UNION ALL SELECT 'Promociones',count(*) FROM promotions.promotions
UNION ALL SELECT 'Usos de cupon',count(*) FROM promotions.coupon_uses
UNION ALL SELECT 'Combos',count(*) FROM combos.combos
UNION ALL SELECT 'Lotes Bulk',count(*) FROM bulk.batch_jobs
UNION ALL SELECT 'Reintentos durables',count(*) FROM bulk.domain_attempts
UNION ALL SELECT 'Auditoria de precios',count(*) FROM price_audit.price_audit_log
ORDER BY indicador;
SELECT 'Entregas H5 Catalog',count(*) FROM catalog.outbox_delivery
UNION ALL SELECT 'Entregas H5 Taxonomy',count(*) FROM taxonomy.outbox_delivery
UNION ALL SELECT 'Entregas H5 Pricing',count(*) FROM pricing.outbox_delivery
UNION ALL SELECT 'Entregas H5 Inventory',count(*) FROM inventory.outbox_delivery
UNION ALL SELECT 'Entregas H5 Bulk',count(*) FROM bulk.outbox_delivery
UNION ALL SELECT 'Recibos Coupon H5',count(*) FROM promotions.h5_coupon_outbox
ORDER BY 1;
\echo 'VALIDACION DE DATOS DEMO: PASS (metadatos sinteticos; no certifica publicacion real en Azure Service Bus ni E2E HTTP).'
