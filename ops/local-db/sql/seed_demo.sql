-- G6 Productos y Ofertas | Seed de demostracion H5 (datos 100% sinteticos)
-- PostgreSQL 17. Ejecutar SOLO con psql sobre g6_local VACIA, despues del kit H5.
-- NO EJECUTAR EN SUPABASE REMOTO NI EN BASES CON DATOS COMPARTIDOS.
-- Orden: Taxonomy -> Catalog -> Pricing -> Inventory -> Promotions -> Combos -> Bulk -> Auditoria.
-- Datos ficticios: productos comerciales, historial de precios, reservas, pedidos,
-- incidencias, cupones, mensajeria historica, importaciones y transacciones.
-- Todos los mensajes del pasado se registran como ya publicados/procesados;
-- NO activa consumidores ni publica eventos reales al broker.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path = pg_catalog, public, extensions;
SET LOCAL catalog.messaging_provider = 'AZURE_SERVICE_BUS';
SET LOCAL catalog.messaging_destinations = 'g6.promotions.from.catalog,g6.combos.from.catalog';
SET CONSTRAINTS ALL DEFERRED;
DO $guard$
DECLARE n int;
BEGIN
  IF current_database() <> 'g6_local' THEN
    RAISE EXCEPTION 'SEED_BLOQUEADO: solo g6_local, nunca Supabase original';
  END IF;
  IF current_setting('server_version_num')::integer / 10000 <> 17 THEN
    RAISE EXCEPTION 'SEED_BLOQUEADO: se requiere PostgreSQL 17';
  END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
  WHERE s.nspname IN ('catalog','taxonomy','pricing','price_audit','promotions','inventory','combos','bulk') AND c.relkind IN ('r','p');
  IF n <> 102 OR to_regclass('g6_local.applied_migrations') IS NULL THEN
    RAISE EXCEPTION 'SEED_BLOQUEADO: estructura G6 H5 incompleta (% tablas)',n;
  END IF;
  IF (SELECT count(*) FROM g6_local.applied_migrations) <> 44 THEN
    RAISE EXCEPTION 'SEED_BLOQUEADO: faltan migraciones del kit';
  END IF;
  IF EXISTS (SELECT 1 FROM catalog.products) OR EXISTS(SELECT 1 FROM pricing.prices)
    OR EXISTS(SELECT 1 FROM inventory.stock_balance) OR EXISTS(SELECT 1 FROM promotions.promotions)
    OR EXISTS(SELECT 1 FROM taxonomy.categories) OR EXISTS(SELECT 1 FROM bulk.batch_jobs)
  THEN RAISE EXCEPTION 'SEED_BLOQUEADO: hay datos de negocio existentes. Recrear solo la base local';
  END IF;
END $guard$;

-- UUID estables en tablas de preparacion temporales. Nunca se tocan IDs reales.
CREATE TEMP TABLE _g6_seed_products (
  k text PRIMARY KEY, nombre text, descripcion text, categoria text,
  tipo text, marca text, sku text, slug text, variantes bool,
  estado text, precio numeric(12,2), peso numeric(8,3)
) ON COMMIT DROP;
INSERT INTO _g6_seed_products VALUES
('P01','Polo DryMotion Negro','Polo tecnico transpirable para entrenamiento diario.','ROPA','ROPA','ANDEFIT','AF-POLO-DRY-NEG-M','polo-drymotion-negro',false,'ACTIVO',79.90,0.220),
('P02','Short Running Motion','Short deportivo ligero con bolsillos de cierre.','ROPA','ROPA','ANDEFIT','AF-SHORT-MOT-M','short-running-motion',false,'ACTIVO',69.90,0.180),
('P03','Botella Termica 750 ml','Botella acero inoxidable de doble pared.','ACCESORIOS','ACCESORIO','ALTURA','ALT-BOT-750','botella-termica-750',false,'ACTIVO',59.90,0.480),
('P04','Mat Yoga Balance 6 mm','Colchoneta antideslizante de alta densidad.','FITNESS','EQUIPAMIENTO','SENDA','SN-MAT-YOGA-6','mat-yoga-balance-6mm',false,'ACTIVO',99.90,1.100),
('P05','Mancuerna Hexagonal 5 kg','Mancuerna recubierta con empunadura metalica.','FITNESS','EQUIPAMIENTO','ALTURA','ALT-MAN-HEX-05','mancuerna-hexagonal-5kg',false,'ACTIVO',129.90,5.000),
('P06','Banda Elasticas Power Medio','Banda de resistencia media de uso funcional.','FITNESS','EQUIPAMIENTO','KUNTUR','KM-BAND-MED','banda-elastica-power-medio',false,'ACTIVO',39.90,0.120),
('P07','Cuerda Saltar Speed','Soga de saltar ajustable con rodamientos.','FITNESS','ACCESORIO','KUNTUR','KM-SOGA-SPEED','cuerda-saltar-speed',false,'ACTIVO',34.90,0.200),
('P08','Guantes Fitness Grip','Guantes antideslizantes con ajuste de muneca.','ACCESORIOS','ACCESORIO','ANDEFIT','AF-GUANTE-GRIP-M','guantes-fitness-grip',false,'ACTIVO',45.90,0.160),
('P09','Balon Futsal Training','Balon de entrenamiento para cancha sintetica.','FITNESS','EQUIPAMIENTO','SENDA','SN-BAL-FUTSAL','balon-futsal-training',false,'ACTIVO',89.90,0.430),
('P10','Mochila Urbana Sport 25L','Mochila deportiva impermeable de 25 litros.','ACCESORIOS','ACCESORIO','ALTURA','ALT-MOC-25L','mochila-urbana-sport-25l',false,'ACTIVO',119.90,0.760),
('P11','Rodillo Recuperacion Flex','Rodillo de espuma para recuperacion muscular.','FITNESS','EQUIPAMIENTO','OLDPEAK','OP-ROL-FLEX','rodillo-recuperacion-flex',false,'INACTIVO',69.90,0.590),
('P12','Reloj Deportivo Serie 1','Reloj deportivo basico de generacion anterior.','ACCESORIOS','ELECTRONICA','OLDPEAK','OP-RELOJ-S1','reloj-deportivo-serie-1',false,'INACTIVO',249.90,0.090),
('P13','Rodillera Protector Flex','Rodillera de compresion descontinuada.','ACCESORIOS','ACCESORIO','OLDPEAK','OP-ROD-FLEX','rodillera-protector-flex',false,'INACTIVO',55.90,0.120),
('P14','Set de Aros de Agilidad','Set de aros para entrenamiento de coordinacion, en preparacion.','FITNESS','EQUIPAMIENTO','SENDA','SN-AROS-AGI','set-aros-agilidad',false,'BORRADOR',109.90,0.600),
('P15','Zapatillas Trail Cordillera','Zapatillas de trail con suela de alto agarre y tallas.','CALZADO','CALZADO','ANDEFIT','AF-TRAIL-BASE','zapatillas-trail-cordillera',true,'ACTIVO',299.00,0.750),
('P16','Zapatillas Urban Classic','Linea de calzado urbano retirada de catalogo.','CALZADO','CALZADO','OLDPEAK','OP-URBAN-BASE','zapatillas-urban-classic',true,'INACTIVO',219.00,0.680);

-- 1. TAXONOMY. Dos niveles, estados, marcas, tipos, atributos y valores.
CREATE TEMP TABLE _g6_cats(k text PRIMARY KEY,nombre text,padre text,nivel smallint) ON COMMIT DROP;
INSERT INTO _g6_cats VALUES
('RAIZ','Deporte y Vida Activa',NULL,1),
('CALZADO','Calzado deportivo','RAIZ',2),
('ROPA','Ropa de entrenamiento','RAIZ',2),
('ACCESORIOS','Accesorios e hidratacion','RAIZ',2),
('FITNESS','Fitness y equipamiento','RAIZ',2);
INSERT INTO taxonomy.categories(id,nombre,descripcion,categoria_padre_id,nivel,orden,estado,taxonomy_version,created_at)
SELECT md5('g6-demo-h5:cat:'||k)::uuid,nombre,'Categoria sintetica de entrenamiento',
       CASE WHEN padre IS NULL THEN NULL ELSE md5('g6-demo-h5:cat:'||padre)::uuid END,
       nivel,row_number() OVER(ORDER BY k)::int,'ACTIVO',2,now()-interval '190 days'
FROM _g6_cats;
INSERT INTO taxonomy.category_seo(id,categoria_id,slug,meta_titulo,meta_descripcion,taxonomy_version)
SELECT md5('g6-demo-h5:seo:'||k)::uuid,md5('g6-demo-h5:cat:'||k)::uuid,
       CASE k WHEN 'RAIZ' THEN 'deporte-y-vida-activa' ELSE lower(replace(k,'_','-')) END,
       nombre||' | G6 Demo','Equipamiento y accesorios deportivos - datos de muestra',1
FROM _g6_cats;
CREATE TEMP TABLE _g6_brands(k text PRIMARY KEY,nombre text,estado text) ON COMMIT DROP;
INSERT INTO _g6_brands VALUES ('ANDEFIT','AndeFit','ACTIVO'),('ALTURA','Altura Sport','ACTIVO'),('SENDA','Senda Athletics','ACTIVO'),('KUNTUR','Kuntur Move','ACTIVO'),('OLDPEAK','OldPeak','INACTIVO');
INSERT INTO taxonomy.brands(id,nombre,descripcion,pais_origen_iso,estado,taxonomy_version)
SELECT md5('g6-demo-h5:brand:'||k)::uuid,nombre,'Marca ficticia de demostracion','PE',estado::taxonomy.estado_entidad,2 FROM _g6_brands;
CREATE TEMP TABLE _g6_types(k text PRIMARY KEY,nombre text) ON COMMIT DROP;
INSERT INTO _g6_types VALUES ('CALZADO','Zapatillas'),('ROPA','Ropa deportiva'),('ACCESORIO','Accesorios deportivos'),('EQUIPAMIENTO','Implementos fitness'),('ELECTRONICA','Electronica deportiva');
INSERT INTO taxonomy.product_types(id,nombre,estado,schema_version,taxonomy_version)
SELECT md5('g6-demo-h5:type:'||k)::uuid,nombre,'ACTIVO',1,2 FROM _g6_types;
INSERT INTO taxonomy.characteristics(id,nombre,tipo,unidad_medida,estado,taxonomy_version)
VALUES
(md5('g6-demo-h5:characteristic:COLOR')::uuid,'Color','LISTA',NULL,'ACTIVO',1),
(md5('g6-demo-h5:characteristic:TALLA')::uuid,'Talla','LISTA',NULL,'ACTIVO',1),
(md5('g6-demo-h5:characteristic:MATERIAL')::uuid,'Material','TEXTO',NULL,'ACTIVO',1),
(md5('g6-demo-h5:characteristic:PESO')::uuid,'Peso','NUMERO','kg','ACTIVO',1);
CREATE TEMP TABLE _g6_vals(c text,v text,nombre text,PRIMARY KEY(c,v)) ON COMMIT DROP;
INSERT INTO _g6_vals VALUES
('COLOR','NEGRO','Negro'),('COLOR','GRIS','Gris'),('COLOR','ROJO','Rojo'),('COLOR','BLANCO','Blanco'),
('TALLA','40','40'),('TALLA','41','41'),('TALLA','42','42');
INSERT INTO taxonomy.characteristic_values(id,caracteristica_id,nombre,estado,taxonomy_version)
SELECT md5('g6-demo-h5:value:'||c||':'||v)::uuid,md5('g6-demo-h5:characteristic:'||c)::uuid,nombre,'ACTIVO',1 FROM _g6_vals;
INSERT INTO taxonomy.product_type_characteristics(id,tipo_producto_id,caracteristica_id,obligatoria,estado)
SELECT md5('g6-demo-h5:ptc:'||v.c)::uuid,md5('g6-demo-h5:type:CALZADO')::uuid,
       md5('g6-demo-h5:characteristic:'||v.c)::uuid,true,'ACTIVO'
FROM (VALUES('COLOR'),('TALLA')) v(c);
INSERT INTO taxonomy.master_deactivation_operations(id,operation_id,entity_type,entity_id,status,reason,correlation_id,source_version,created_at)
VALUES (md5('g6-demo-h5:tax:deactivation')::uuid,md5('g6-demo-h5:tax:operation')::uuid,'BRAND',
        md5('g6-demo-h5:brand:OLDPEAK')::uuid,'COMPLETED','Marca de catalogo antiguo descontinuada',
        md5('g6-demo-h5:tax:correlation')::uuid,1,now()-interval '40 days');

-- 2. CATALOG. Insercion BORRADOR, luego imagenes, perfiles y dependencies,
-- finalmente activacion/desactivacion real mediante UPDATE (triggers vigentes).
INSERT INTO catalog.products(id,nombre,descripcion,categoria_id,tipo_producto_id,marca_id,sku_base,slug,tiene_variantes,estado,catalog_version,created_at)
SELECT md5('g6-demo-h5:product:'||p.k)::uuid,p.nombre,p.descripcion,
       md5('g6-demo-h5:cat:'||p.categoria)::uuid::text,
       md5('g6-demo-h5:type:'||p.tipo)::uuid::text,
       md5('g6-demo-h5:brand:'||p.marca)::uuid::text,
       p.sku,p.slug,p.variantes,'BORRADOR',1,now()-interval '170 days' FROM _g6_seed_products p;
CREATE TEMP TABLE _g6_variants(k text PRIMARY KEY,pk text,sku text,color text,talla text,estado text,precio numeric(12,2)) ON COMMIT DROP;
INSERT INTO _g6_variants VALUES
('V15A','P15','AF-TRAIL-NEG-42','NEGRO','42','ACTIVA',299.00),
('V15B','P15','AF-TRAIL-GRI-41','GRIS','41','ACTIVA',299.00),
('V15C','P15','AF-TRAIL-ROJ-40','ROJO','40','INACTIVA',279.00),
('V16A','P16','OP-URBAN-BLA-41','BLANCO','41','INACTIVA',219.00),
('V16B','P16','OP-URBAN-NEG-42','NEGRO','42','INACTIVA',219.00);
INSERT INTO catalog.variants(id,product_id,sku,identifying_key,estado,catalog_version,created_at)
SELECT md5('g6-demo-h5:variant:'||v.k)::uuid,md5('g6-demo-h5:product:'||v.pk)::uuid,v.sku,
       jsonb_build_object(
         md5('g6-demo-h5:characteristic:COLOR')::uuid::text,
         jsonb_build_object('valor_id',md5('g6-demo-h5:value:COLOR:'||v.color)::uuid::text),
         md5('g6-demo-h5:characteristic:TALLA')::uuid::text,
         jsonb_build_object('valor_id',md5('g6-demo-h5:value:TALLA:'||v.talla)::uuid::text)),
       'BORRADOR',1,now()-interval '160 days' FROM _g6_variants v;
INSERT INTO catalog.product_identifying_characteristics(id,product_id,caracteristica_id)
SELECT md5('g6-demo-h5:product-ident:'||p.k||':'||c.k)::uuid,md5('g6-demo-h5:product:'||p.k)::uuid,
       md5('g6-demo-h5:characteristic:'||c.k)::uuid::text
FROM _g6_seed_products p CROSS JOIN (VALUES('COLOR'),('TALLA')) c(k) WHERE p.variantes;
INSERT INTO catalog.variant_attribute_values(id,variant_id,caracteristica_id,nombre_snapshot,valor_id,valor,es_identificador)
SELECT md5('g6-demo-h5:var-attr:'||v.k||':'||c.k)::uuid,md5('g6-demo-h5:variant:'||v.k)::uuid,
       md5('g6-demo-h5:characteristic:'||c.k)::uuid::text,c.nombre,
       md5('g6-demo-h5:value:'||c.k||':'||CASE WHEN c.k='COLOR' THEN v.color ELSE v.talla END)::uuid::text,
       to_jsonb(CASE WHEN c.k='COLOR' THEN v.color ELSE v.talla END),true
FROM _g6_variants v CROSS JOIN (VALUES('COLOR','Color'),('TALLA','Talla')) c(k,nombre);
INSERT INTO catalog.product_attribute_values(id,product_id,caracteristica_id,nombre_snapshot,valor)
SELECT md5('g6-demo-h5:material:'||p.k)::uuid,md5('g6-demo-h5:product:'||p.k)::uuid,
       md5('g6-demo-h5:characteristic:MATERIAL')::uuid::text,'Material',
       to_jsonb(CASE WHEN p.tipo='ROPA' THEN 'Poliester tecnico' WHEN p.tipo='CALZADO' THEN 'Malla sintetica' ELSE 'Material reforzado' END)
FROM _g6_seed_products p;
INSERT INTO catalog.product_images(id,product_id,url,principal,posicion)
SELECT md5('g6-demo-h5:img-product:'||p.k)::uuid,md5('g6-demo-h5:product:'||p.k)::uuid,
       'https://placehold.co/700x700/png?text='||replace(p.slug,'-','+'),true,0
FROM _g6_seed_products p;
INSERT INTO catalog.variant_images(id,variant_id,url,posicion)
SELECT md5('g6-demo-h5:img-var:'||v.k)::uuid,md5('g6-demo-h5:variant:'||v.k)::uuid,
       'https://placehold.co/700x700/png?text='||replace(v.sku,'-','+'),0 FROM _g6_variants v;
INSERT INTO catalog.sku_physical_profiles(id,sku_identity_id,peso_kg,largo_cm,ancho_cm,alto_cm)
SELECT md5('g6-demo-h5:profile:'||s.sku)::uuid,s.id,
       COALESCE(p.peso,0.75),CASE WHEN p.tipo='CALZADO' THEN 34 ELSE 28 END,
       CASE WHEN p.tipo='CALZADO' THEN 22 ELSE 18 END,CASE WHEN p.tipo='CALZADO' THEN 14 ELSE 12 END
FROM catalog.sku_identity s
LEFT JOIN _g6_seed_products p ON p.sku=s.sku
LEFT JOIN _g6_variants v ON v.sku=s.sku
WHERE (p.k IS NOT NULL AND NOT p.variantes) OR v.k IS NOT NULL;
-- Preparaciones que representan respuestas durables recibidas por los servicios.
INSERT INTO catalog.activation_checks(id,product_id,sku,dependency,operation_id,correlation_id,request_payload,state,result_payload,result_message_id,created_at)
SELECT md5('g6-demo-h5:check:price:'||p.k)::uuid,md5('g6-demo-h5:product:'||p.k)::uuid,
       p.sku,'PRICING',md5('g6-demo-h5:op:pricing:'||p.k)::uuid,
       md5('g6-demo-h5:correlation:pricing:'||p.k)::uuid,
       jsonb_build_object('product_id',md5('g6-demo-h5:product:'||p.k)::uuid,'demo',true),
       'COMPLETED',jsonb_build_object('status','COMPLETED','service','pricing-svc','synthetic',true),
       md5('g6-demo-h5:message:pricing:'||p.k)::uuid,now()-interval '100 days'
FROM _g6_seed_products p WHERE p.estado <> 'BORRADOR';
INSERT INTO catalog.activation_checks(id,product_id,sku,dependency,operation_id,correlation_id,request_payload,state,result_payload,result_message_id,created_at)
SELECT md5('g6-demo-h5:check:inventory:'||p.k)::uuid,md5('g6-demo-h5:product:'||p.k)::uuid,
       p.sku,'INVENTORY',md5('g6-demo-h5:op:inventory:'||p.k)::uuid,
       md5('g6-demo-h5:correlation:inventory:'||p.k)::uuid,
       jsonb_build_object('sku',p.sku,'demo',true),'COMPLETED',
       jsonb_build_object('status','COMPLETED','service','inventory-svc','synthetic',true),
       md5('g6-demo-h5:message:inventory:'||p.k)::uuid,now()-interval '95 days'
FROM _g6_seed_products p WHERE p.estado <> 'BORRADOR' AND NOT p.variantes;
INSERT INTO catalog.activation_checks(id,product_id,variant_id,sku,dependency,operation_id,correlation_id,request_payload,state,result_payload,result_message_id,created_at)
SELECT md5('g6-demo-h5:check:variant:'||v.k)::uuid,md5('g6-demo-h5:product:'||v.pk)::uuid,
       md5('g6-demo-h5:variant:'||v.k)::uuid,v.sku,'INVENTORY',
       md5('g6-demo-h5:op:variant:'||v.k)::uuid,md5('g6-demo-h5:correlation:variant:'||v.k)::uuid,
       jsonb_build_object('sku',v.sku,'demo',true),'COMPLETED',
       jsonb_build_object('status','COMPLETED','service','inventory-svc','synthetic',true),
       md5('g6-demo-h5:message:variant:'||v.k)::uuid,now()-interval '92 days'
FROM _g6_variants v;
-- Secuencia de estado: las referencias estan preparadas antes de activar.
UPDATE catalog.variants SET estado='ACTIVA' WHERE id IN
  (SELECT md5('g6-demo-h5:variant:'||k)::uuid FROM _g6_variants WHERE estado='ACTIVA' OR k='V16A');
UPDATE catalog.products SET estado='ACTIVO' WHERE id IN
  (SELECT md5('g6-demo-h5:product:'||k)::uuid FROM _g6_seed_products WHERE estado <> 'BORRADOR');
UPDATE catalog.products SET estado='INACTIVO' WHERE id IN
  (SELECT md5('g6-demo-h5:product:'||k)::uuid FROM _g6_seed_products WHERE estado='INACTIVO');
UPDATE catalog.variants SET estado='INACTIVA' WHERE id=md5('g6-demo-h5:variant:V16A')::uuid;
UPDATE catalog.variants SET estado='INACTIVA' WHERE id IN
  (SELECT md5('g6-demo-h5:variant:'||k)::uuid FROM _g6_variants WHERE estado='INACTIVA' AND k<>'V16A');

-- Historial ya publicado; nunca dejar estos eventos listos para reenvio.
INSERT INTO catalog.outbox(message_id,event_name,kind,correlation_id,occurred_at,payload,published_at,attempts,created_at)
SELECT md5('g6-demo-h5:catalog:deactivated:'||p.k)::uuid,'catalog.product.deactivated','event',
       md5('g6-demo-h5:catalog:corr:'||p.k)::uuid,now()-interval '35 days',
       jsonb_build_object('product_id',md5('g6-demo-h5:product:'||p.k)::uuid,'sku',p.sku,'synthetic',true),
       now()-interval '35 days'+interval '4 seconds',1,now()-interval '35 days'
FROM _g6_seed_products p WHERE p.estado='INACTIVO';
UPDATE catalog.outbox_delivery d
SET published_at=o.published_at, attempts=GREATEST(o.attempts,1)
FROM catalog.outbox o
WHERE d.message_id=o.message_id AND o.event_name='catalog.product.deactivated';

-- 3. PRICING. Tres canales, precios actuales y versiones historicas sin solape.
CREATE TEMP TABLE _g6_price_targets(target_key text,product_id text,sku text,base_price numeric(12,2),active bool) ON COMMIT DROP;
INSERT INTO _g6_price_targets
SELECT p.k,NULL::text,p.sku,p.precio,(p.estado='ACTIVO')
FROM _g6_seed_products p WHERE NOT p.variantes AND p.estado<>'BORRADOR'
UNION ALL
SELECT v.k,NULL::text,v.sku,v.precio,(v.estado='ACTIVA' AND p.estado='ACTIVO')
FROM _g6_variants v JOIN _g6_seed_products p ON p.k=v.pk
UNION ALL
SELECT p.k||'-PARENT',md5('g6-demo-h5:product:'||p.k)::uuid::text,NULL::text,p.precio,p.estado='ACTIVO'
FROM _g6_seed_products p WHERE p.variantes;
INSERT INTO pricing.prices(id,product_id,sku,channel_id,price_version,created_at)
SELECT md5('g6-demo-h5:price:'||t.target_key||':'||ch.c)::uuid,t.product_id,t.sku,ch.c,
       CASE WHEN ch.c='MARKETPLACE' AND t.target_key IN ('P01','P03','P05','V15A') THEN 2 ELSE 1 END,
       now()-interval '150 days'
FROM _g6_price_targets t CROSS JOIN (VALUES('MARKETPLACE'),('CHATBOT'),('RETAIL')) ch(c);
INSERT INTO pricing.price_validities(id,price_id,precio_regular,precio_oferta,currency,valid_from,valid_until,price_version,motivo_cambio,usuario_id,created_at)
SELECT md5('g6-demo-h5:price-valid:prev:'||p.id::text)::uuid,p.id,
       round(t.base_price*1.10,2),NULL,'PEN',now()-interval '150 days',now()-interval '45 days',1,
       'Precio inicial historico antes de campana','demo-gestor-comercial',now()-interval '150 days'
FROM pricing.prices p JOIN _g6_price_targets t ON t.sku IS NOT DISTINCT FROM p.sku
 AND t.product_id IS NOT DISTINCT FROM p.product_id
WHERE p.price_version=2;
INSERT INTO pricing.price_validities(id,price_id,precio_regular,precio_oferta,currency,valid_from,valid_until,price_version,motivo_cambio,usuario_id,created_at)
SELECT md5('g6-demo-h5:price-valid:current:'||p.id::text)::uuid,p.id,t.base_price,
       CASE WHEN p.channel_id='MARKETPLACE' AND t.active AND t.base_price>50
            THEN round(t.base_price*0.92,2) ELSE NULL END,
       'PEN',CASE WHEN p.price_version=2 THEN now()-interval '45 days' ELSE now()-interval '150 days' END,
       NULL,p.price_version,'Tarifa comercial vigente de demostracion','demo-gestor-comercial',
       now()-interval '45 days'
FROM pricing.prices p JOIN _g6_price_targets t ON t.sku IS NOT DISTINCT FROM p.sku
 AND t.product_id IS NOT DISTINCT FROM p.product_id;
INSERT INTO pricing.outbox(message_id,event_name,kind,correlation_id,occurred_at,payload,published_at,attempts,created_at)
SELECT md5('g6-demo-h5:price-event:'||t.target_key)::uuid,'pricing.price.changed','event',
       md5('g6-demo-h5:price-correlation:'||t.target_key)::uuid,now()-interval '45 days',
       jsonb_build_object('sku',t.sku,'product_id',t.product_id,'channel','MARKETPLACE','price',t.base_price,'synthetic',true),
       now()-interval '45 days'+interval '3 seconds',1,now()-interval '45 days'
FROM _g6_price_targets t WHERE t.target_key IN('P01','P03','P05','V15A','P11');
INSERT INTO pricing.outbox_delivery(message_id,destination,route_version,transport,created_at,next_attempt_at,attempts,sent_at)
SELECT o.message_id,'g6.price-audit.from.pricing',1,'AZURE_SERVICE_BUS',o.created_at,o.created_at,
       GREATEST(o.attempts,1),o.published_at
FROM pricing.outbox o WHERE o.event_name='pricing.price.changed';
INSERT INTO pricing.inbox(message_id,handler,event_name,correlation_id,payload,result,processed_at,created_at)
SELECT md5('g6-demo-h5:price-init-inbox:'||t.target_key)::uuid,'pricing.product.initialization.v1',
       'pricing.product.initialization.requested',md5('g6-demo-h5:price-correlation:'||t.target_key)::uuid,
       jsonb_build_object('sku',t.sku,'product_id',t.product_id,'demo',true),'COMPLETED',now()-interval '60 days',now()-interval '60 days'
FROM _g6_price_targets t WHERE t.target_key IN ('P01','P05','V15A');

-- 4. INVENTORY. Existencias, disponibilidad, reservas e incidencias.
INSERT INTO inventory.locations(id,code,name,type,active,created_at) VALUES
(md5('g6-demo-h5:location:MIRAFLORES')::uuid,'TIENDA-MIRAFLORES','Tienda Miraflores, Lima','TIENDA',true,now()-interval '180 days'),
(md5('g6-demo-h5:location:ALMACEN')::uuid,'ALMACEN-CENTRAL','Almacen central de Lima','ALMACEN',true,now()-interval '180 days'),
(md5('g6-demo-h5:location:SURCO')::uuid,'TIENDA-SURCO','Local Surco (cerrado)','TIENDA',false,now()-interval '180 days');
CREATE TEMP TABLE _g6_skus AS
SELECT p.k,p.sku,md5('g6-demo-h5:product:'||p.k)::uuid product_id,
       p.estado='ACTIVO' AS active
FROM _g6_seed_products p WHERE NOT p.variantes AND p.estado<>'BORRADOR'
UNION ALL
SELECT v.k,v.sku,md5('g6-demo-h5:product:'||v.pk)::uuid,
       (v.estado='ACTIVA' AND p.estado='ACTIVO')
FROM _g6_variants v JOIN _g6_seed_products p ON p.k=v.pk;
INSERT INTO inventory.sku_lifecycle(sku_id,product_id,sku_version,active,changed_at)
SELECT sku,product_id,CASE WHEN active THEN 2 ELSE 1 END,active,now()-interval '38 days' FROM _g6_skus;
-- Los SKU-base de productos con variantes NO son vendibles.
INSERT INTO inventory.sku_lifecycle(sku_id,product_id,sku_version,active,changed_at)
SELECT p.sku,md5('g6-demo-h5:product:'||p.k)::uuid,1,false,now()-interval '38 days'
FROM _g6_seed_products p WHERE p.variantes;
INSERT INTO inventory.stock_balance(sku_id,location_id,on_hand,reserved,blocked,stock_version,created_at)
SELECT s.sku,loc.id,
 CASE WHEN NOT s.active THEN 0
      WHEN s.k='V15B' THEN 0
      WHEN loc.code='ALMACEN-CENTRAL' THEN CASE WHEN s.k='P05' THEN 10 ELSE 22 END
      WHEN s.k='P01' THEN 28 WHEN s.k='P03' THEN 35 WHEN s.k='P05' THEN 14
      WHEN s.k='P06' THEN 4 WHEN s.k='V15A' THEN 12
      ELSE 17 END,
 CASE WHEN loc.code='TIENDA-MIRAFLORES' AND s.k='P01' THEN 2
      WHEN loc.code='TIENDA-MIRAFLORES' AND s.k='P03' THEN 1 ELSE 0 END,
 CASE WHEN loc.code='TIENDA-MIRAFLORES' AND s.k='P05' THEN 3 ELSE 0 END,
 CASE WHEN loc.code='TIENDA-MIRAFLORES' AND s.k IN('P01','P03','P05') THEN 3 ELSE 2 END,
 now()-interval '70 days'
FROM _g6_skus s CROSS JOIN inventory.locations loc WHERE loc.active;
INSERT INTO inventory.stock_threshold_override(sku_id,location_id,umbral_efectivo)
VALUES('KM-BAND-MED',NULL,5),('AF-TRAIL-GRI-41',NULL,4),('ALT-MAN-HEX-05',NULL,6);
INSERT INTO inventory.dashboard_projection(sku_id,location_id,on_hand,reserved,blocked,status,umbral_efectivo,updated_at)
SELECT sku_id,location_id,on_hand,reserved,blocked,
       CASE WHEN available=0 THEN 'AGOTADO'::inventory.stock_status
            WHEN available<=5 THEN 'STOCK_BAJO'::inventory.stock_status
            ELSE 'DISPONIBLE'::inventory.stock_status END,5,now()-interval '2 days'
FROM inventory.stock_balance;
INSERT INTO inventory.commercial_fulfillment_routes(channel_id,mode,fulfillment_ref,location_id,active) VALUES
('MARKETPLACE','RETIRO_TIENDA','TIENDA-MIRAFLORES',md5('g6-demo-h5:location:MIRAFLORES')::uuid,true),
('MARKETPLACE','ENVIO_DOMICILIO','LIMA-METROPOLITANA',md5('g6-demo-h5:location:ALMACEN')::uuid,true),
('CHATBOT','RETIRO_TIENDA','TIENDA-MIRAFLORES',md5('g6-demo-h5:location:MIRAFLORES')::uuid,true),
('RETAIL','VENTA_TIENDA','TIENDA-MIRAFLORES',md5('g6-demo-h5:location:MIRAFLORES')::uuid,true);
CREATE TEMP TABLE _g6_reservas(k text PRIMARY KEY, sku text, estado text, qty int, pedido text, dias int) ON COMMIT DROP;
INSERT INTO _g6_reservas VALUES
('R01','AF-POLO-DRY-NEG-M','ACTIVA',2,'PED-2026-01321',1),
('R02','ALT-BOT-750','ACTIVA',1,'PED-2026-01322',1),
('R03','AF-POLO-DRY-NEG-M','CONSUMIDA',1,'PED-2026-01231',-16),
('R04','SN-MAT-YOGA-6','LIBERADA',1,'PED-2026-01280',-9),
('R05','ALT-MOC-25L','EXPIRADA',1,'PED-2026-01291',-7);
INSERT INTO inventory.reservations(id,reservation_id,status,expires_at,idempotency_key,intention,correlation_id,order_id,operation_id,consumed_at,released_at,expired_at,created_at,request_fingerprint,accepted_payload)
SELECT md5('g6-demo-h5:reservation:'||r.k)::uuid,md5('g6-demo-h5:reservation-external:'||r.k)::uuid,
       r.estado::inventory.reservation_status,now()+r.dias*interval '1 day',
       'DEMO-RESERVA-'||r.k,'reservar',md5('g6-demo-h5:reservation-corr:'||r.k)::uuid,
       r.pedido,md5('g6-demo-h5:reservation-op:'||r.k)::uuid,
       CASE WHEN r.estado='CONSUMIDA' THEN now()-interval '17 days' ELSE NULL END,
       CASE WHEN r.estado='LIBERADA' THEN now()-interval '10 days' ELSE NULL END,
       CASE WHEN r.estado='EXPIRADA' THEN now()-interval '7 days' ELSE NULL END,
       now()-interval '20 days',repeat(md5('g6-demo-h5:reservation:'||r.k),2),
       jsonb_build_object('sku',r.sku,'quantity',r.qty,'order_id',r.pedido,'synthetic',true)
FROM _g6_reservas r;
INSERT INTO inventory.reservation_lines(reservation_id,sku_id,location_id,quantity)
SELECT md5('g6-demo-h5:reservation:'||r.k)::uuid,r.sku,
       md5('g6-demo-h5:location:MIRAFLORES')::uuid,r.qty FROM _g6_reservas r;
CREATE TEMP TABLE _g6_inv_ops(k text,sku text,tipo text,status text,qty int,pedido text,days_ago int,result text) ON COMMIT DROP;
INSERT INTO _g6_inv_ops VALUES
('OP01','AF-POLO-DRY-NEG-M','AJUSTE_ABSOLUTO','APLICADO',33,NULL,85,'STOCK_INITIALIZED'),
('OP02','AF-POLO-DRY-NEG-M','CONSUMO','APLICADO',5,'PED-2026-01230',20,'STOCK_CONSUMED'),
('OP03','AF-POLO-DRY-NEG-M','RESERVA','APLICADO',2,'PED-2026-01321',1,'STOCK_RESERVED'),
('OP04','ALT-BOT-750','RESERVA','APLICADO',1,'PED-2026-01322',1,'STOCK_RESERVED'),
('OP05','SN-MAT-YOGA-6','LIBERACION','APLICADO',1,'PED-2026-01280',10,'RESERVATION_RELEASED'),
('OP06','ALT-MOC-25L','EXPIRACION','APLICADO',1,'PED-2026-01291',7,'RESERVATION_EXPIRED'),
('OP07','ALT-MAN-HEX-05','INCIDENCIA_BLOQUEO','APLICADO',3,NULL,3,'STOCK_BLOCKED'),
('OP08','AF-TRAIL-GRI-41','RESERVA','RECHAZADO',1,'PED-2026-01320',2,'OUT_OF_STOCK'),
('OP09','SN-MAT-YOGA-6','CONSUMO','APLICADO',2,'PED-2026-01254',12,'STOCK_CONSUMED'),
('OP10','KM-BAND-MED','CONCILIACION_OFFLINE','REQUIRES_REVIEW',1,'PED-2026-01264',11,'REQUIRES_REVIEW'),
('OP11','ALT-BOT-750','REINTEGRO','APLICADO',1,'PED-2026-01210',30,'STOCK_RETURNED');
INSERT INTO inventory.inventory_operations(id,operation_type,idempotency_key,intention,status,sku_id,location_id,quantity_requested,quantity_applied,result_code,correlation_id,order_id,operation_id,accepted_at,applied_at,created_at,client_id,request_fingerprint,request_payload,result_payload)
SELECT md5('g6-demo-h5:inv-op:'||o.k)::uuid,o.tipo::inventory.operation_type,
       'DEMO-INVENTORY-'||o.k,lower(o.tipo),o.status::inventory.operation_status,
       o.sku,md5('g6-demo-h5:location:MIRAFLORES')::uuid,o.qty,
       CASE WHEN o.status='APLICADO' THEN o.qty ELSE 0 END,o.result,
       md5('g6-demo-h5:inv-corr:'||o.k)::uuid,o.pedido,
       md5('g6-demo-h5:inv-operation:'||o.k)::uuid,
       now()-o.days_ago*interval '1 day',CASE WHEN o.status='APLICADO' THEN now()-o.days_ago*interval '1 day'+interval '2 seconds' ELSE NULL END,
       now()-o.days_ago*interval '1 day','g6-demo-local',repeat(md5('g6-demo-h5:inv-op:'||o.k),2),
       jsonb_build_object('sku',o.sku,'quantity',o.qty,'order_id',o.pedido,'synthetic',true),
       jsonb_build_object('status',o.status,'result_code',o.result,'synthetic',true)
FROM _g6_inv_ops o;
INSERT INTO inventory.kardex(sku_id,location_id,operation_type,operation_id,quantity,on_hand_before,on_hand_after,reserved_before,reserved_after,blocked_before,blocked_after,stock_version,correlation_id,created_at)
VALUES
('AF-POLO-DRY-NEG-M',md5('g6-demo-h5:location:MIRAFLORES')::uuid,'AJUSTE_ABSOLUTO',md5('g6-demo-h5:inv-operation:OP01')::uuid,33,0,33,0,0,0,0,1,md5('g6-demo-h5:inv-corr:OP01')::uuid,now()-interval '85 days'),
('AF-POLO-DRY-NEG-M',md5('g6-demo-h5:location:MIRAFLORES')::uuid,'CONSUMO',md5('g6-demo-h5:inv-operation:OP02')::uuid,-5,33,28,0,0,0,0,2,md5('g6-demo-h5:inv-corr:OP02')::uuid,now()-interval '20 days'),
('AF-POLO-DRY-NEG-M',md5('g6-demo-h5:location:MIRAFLORES')::uuid,'RESERVA',md5('g6-demo-h5:inv-operation:OP03')::uuid,2,28,28,0,2,0,0,3,md5('g6-demo-h5:inv-corr:OP03')::uuid,now()-interval '1 day'),
('ALT-MAN-HEX-05',md5('g6-demo-h5:location:MIRAFLORES')::uuid,'INCIDENCIA_BLOQUEO',md5('g6-demo-h5:inv-operation:OP07')::uuid,3,14,14,0,0,0,3,3,md5('g6-demo-h5:inv-corr:OP07')::uuid,now()-interval '3 days');
INSERT INTO inventory.incidencias(incidencia_id,sku_id,location_id,estado,cantidad_bloqueada,idempotency_key,correlation_id,created_at)
VALUES(md5('g6-demo-h5:incident:001')::uuid,'ALT-MAN-HEX-05',md5('g6-demo-h5:location:MIRAFLORES')::uuid,
       'ABIERTA',3,'DEMO-INCIDENCIA-001',md5('g6-demo-h5:incident:corr:001')::uuid,now()-interval '3 days');
INSERT INTO inventory.offline_sale_reconciliations(client_id,offline_sale_id,operation_id,order_id,request_fingerprint,request_payload,result_payload,status,completed_at)
VALUES
('CAJA-MIRAFLORES','OFF-2026-00071',md5('g6-demo-h5:offline:71')::uuid,'PED-2026-01270',repeat(md5('g6-demo-h5:offline:71'),2),'{"sku":"AF-POLO-DRY-NEG-M","quantity":1,"demo":true}'::jsonb,'{"result":"CONCILIATED","demo":true}'::jsonb,'COMPLETED',now()-interval '9 days'),
('CAJA-MIRAFLORES','OFF-2026-00072',md5('g6-demo-h5:offline:72')::uuid,'PED-2026-01264',repeat(md5('g6-demo-h5:offline:72'),2),'{"sku":"KM-BAND-MED","quantity":1,"demo":true}'::jsonb,'{"result":"REQUIRES_REVIEW","demo":true}'::jsonb,'REQUIRES_REVIEW',now()-interval '11 days');

-- 5. PROMOTIONS. Vigentes, vencidas, desactivadas, cupones, usos y recomendaciones.
CREATE TEMP TABLE _g6_promos(k text PRIMARY KEY,nombre text,tipo text,valor numeric,modalidad text,estado text,from_days int,to_days int,sku text) ON COMMIT DROP;
INSERT INTO _g6_promos VALUES
('PROM01','Semana Fitness 12%','PORCENTAJE',12,'AUTOMATICA','ACTIVO',-20,40,'ALT-MAN-HEX-05'),
('PROM02','Promo Mat Yoga 15 soles','MONTO_FIJO',15,'AUTOMATICA','ACTIVO',-15,20,'SN-MAT-YOGA-6'),
('PROM03','Cupon BIENVENIDO10','PORCENTAJE',10,'CUPON','ACTIVO',-100,90,'AF-POLO-DRY-NEG-M'),
('PROM04','Cupon INKA15 primavera','PORCENTAJE',15,'CUPON','INACTIVO',-80,-5,'ALT-BOT-750'),
('PROM05','Promo antigua rodilleras','MONTO_FIJO',10,'AUTOMATICA','INACTIVO',-140,-20,'OP-ROD-FLEX');
INSERT INTO promotions.promotions(id,name,discount_type,discount_value,modality,state,valid_from,valid_until,priority,enabled_channels,created_at)
SELECT md5('g6-demo-h5:promo:'||k)::uuid,nombre,tipo,valor,modalidad,
       'ACTIVO',now()+from_days*interval '1 day',now()+to_days*interval '1 day',
       row_number() OVER(ORDER BY k)::int,ARRAY['MARKETPLACE','CHATBOT','RETAIL','VENTAS'],now()-interval '120 days'
FROM _g6_promos;
INSERT INTO promotions.promotion_scopes(promotion_id,sku)
SELECT md5('g6-demo-h5:promo:'||k)::uuid,sku FROM _g6_promos;
INSERT INTO promotions.combination_policy(promotion_id,pricing_offer,automatic_promotion,coupon)
SELECT md5('g6-demo-h5:promo:'||k)::uuid,false,(modalidad='AUTOMATICA'),(modalidad='CUPON') FROM _g6_promos;
INSERT INTO promotions.coupons(id,promotion_id,code,state,minimum_amount,max_global_uses,max_customer_uses,cancellation_policy)
VALUES
(md5('g6-demo-h5:coupon:BIENVENIDO10')::uuid,md5('g6-demo-h5:promo:PROM03')::uuid,'BIENVENIDO10','ACTIVO',50,200,2,'RESTAURAR_EN_CANCELACION'),
(md5('g6-demo-h5:coupon:INKA15')::uuid,md5('g6-demo-h5:promo:PROM04')::uuid,'INKA15','ACTIVO',70,150,2,'RESTAURAR_EN_CANCELACION');
INSERT INTO promotions.coupon_uses(id,coupon_id,promotion_id,order_id,customer_ref,channel_id,consumed_at,cancellation_policy,created_at)
VALUES
(md5('g6-demo-h5:coupon-use:01')::uuid,md5('g6-demo-h5:coupon:BIENVENIDO10')::uuid,md5('g6-demo-h5:promo:PROM03')::uuid,'PED-2026-01231',md5('g6-demo-h5:customer:01')::uuid,'MARKETPLACE',now()-interval '17 days','RESTAURAR_EN_CANCELACION',now()-interval '17 days'),
(md5('g6-demo-h5:coupon-use:02')::uuid,md5('g6-demo-h5:coupon:BIENVENIDO10')::uuid,md5('g6-demo-h5:promo:PROM03')::uuid,'PED-2026-01321',md5('g6-demo-h5:customer:02')::uuid,'CHATBOT',now()-interval '1 day','RESTAURAR_EN_CANCELACION',now()-interval '1 day'),
(md5('g6-demo-h5:coupon-use:03')::uuid,md5('g6-demo-h5:coupon:INKA15')::uuid,md5('g6-demo-h5:promo:PROM04')::uuid,'PED-2026-01198',md5('g6-demo-h5:customer:03')::uuid,'RETAIL',now()-interval '35 days','RESTAURAR_EN_CANCELACION',now()-interval '35 days');
UPDATE promotions.coupon_uses SET restored_at=now()-interval '34 days' WHERE id=md5('g6-demo-h5:coupon-use:03')::uuid;
UPDATE promotions.promotions SET state='INACTIVO'
WHERE id IN (SELECT md5('g6-demo-h5:promo:'||k)::uuid FROM _g6_promos WHERE estado='INACTIVO');
UPDATE promotions.coupons SET state='INACTIVO' WHERE code='INKA15';
INSERT INTO promotions.coupon_command_receipts(operation_id,order_id,source_client_id,intention,coupon_code,reservation_id,commercial_snapshot_ref,request_fingerprint,request_payload,status,result_payload,received_at,completed_at)
VALUES
(md5('g6-demo-h5:coupon-command:01')::uuid,'PED-2026-01231','modulo-ventas','CONSUMIR','BIENVENIDO10',
 md5('g6-demo-h5:reservation-external:R03')::uuid,'snapshot:PED-2026-01231',
 repeat(md5('g6-demo-h5:coupon-command:01'),2),'{"coupon_code":"BIENVENIDO10","synthetic":true}'::jsonb,
 'COMPLETED','{"discount_applied":7.99,"currency":"PEN","synthetic":true}'::jsonb,now()-interval '17 days',now()-interval '17 days'+interval '4 seconds'),
(md5('g6-demo-h5:coupon-command:02')::uuid,'PED-2026-01320','modulo-ventas','CONSUMIR','DESCONOCIDO',
 md5('g6-demo-h5:reservation-external:R01')::uuid,'snapshot:PED-2026-01320',
 repeat(md5('g6-demo-h5:coupon-command:02'),2),'{"coupon_code":"DESCONOCIDO","synthetic":true}'::jsonb,
 'REJECTED','{"error":"COUPON_NOT_FOUND","synthetic":true}'::jsonb,now()-interval '2 days',now()-interval '2 days'+interval '2 seconds');
INSERT INTO promotions.h5_coupon_operations(operation_id,message_id,source_client_id,order_id,operation_type,request_fingerprint,command,status,accepted_at,updated_at,completed_at,result_payload)
VALUES(md5('g6-demo-h5:h5coupon:01')::uuid,md5('g6-demo-h5:h5coupon:message:01')::uuid,
 'modulo-ventas','PED-2026-01231','CONSUMIR_CUPON',repeat(md5('g6-demo-h5:h5coupon:01'),2),
 '{"code":"BIENVENIDO10","synthetic":true}'::jsonb,'COMPLETED',now()-interval '17 days',now()-interval '17 days',
 now()-interval '17 days'+interval '5 seconds','{"status":"COMPLETED","synthetic":true}'::jsonb);
INSERT INTO promotions.h5_coupon_outbox(message_id,operation_id,destination,sent_at,attempts,created_at,next_attempt_at)
VALUES(md5('g6-demo-h5:h5coupon:message:01')::uuid,md5('g6-demo-h5:h5coupon:01')::uuid,
       'g6.promotions.commands',now()-interval '17 days'+interval '3 seconds',1,now()-interval '17 days',now()-interval '17 days');
INSERT INTO promotions.recommendation_rules(id,name,recommendation_type,origin_type,origin_id,priority,state,valid_from,valid_until)
VALUES
(md5('g6-demo-h5:recommend:01')::uuid,'Complementos para entrenamiento','CROSS_SELL','PRODUCTO',md5('g6-demo-h5:product:P01')::uuid::text,1,'ACTIVO',now()-interval '30 days',now()+interval '100 days'),
(md5('g6-demo-h5:recommend:02')::uuid,'Mejora de zapatillas','UPSELL','PRODUCTO',md5('g6-demo-h5:product:P16')::uuid::text,2,'ACTIVO',now()-interval '25 days',now()+interval '80 days'),
(md5('g6-demo-h5:recommend:03')::uuid,'Historico de accesorios','CROSS_SELL','PRODUCTO',md5('g6-demo-h5:product:P11')::uuid::text,3,'INACTIVO',now()-interval '130 days',now()-interval '10 days');
INSERT INTO promotions.recommendation_items(rule_id,product_id,item_order,superiority_criterion,commercial_justification)
VALUES
(md5('g6-demo-h5:recommend:01')::uuid,md5('g6-demo-h5:product:P03')::uuid::text,1,NULL,'Combina entrenamiento e hidratacion'),
(md5('g6-demo-h5:recommend:01')::uuid,md5('g6-demo-h5:product:P07')::uuid::text,2,NULL,'Complemento para trabajo cardiovascular'),
(md5('g6-demo-h5:recommend:02')::uuid,md5('g6-demo-h5:product:P15')::uuid::text,1,'MAYOR_RENDIMIENTO','Suela de mayor agarre y mejor amortiguacion'),
(md5('g6-demo-h5:recommend:03')::uuid,md5('g6-demo-h5:product:P08')::uuid::text,1,NULL,'Recomendacion comercial ya desactivada');
INSERT INTO promotions.catalog_projection(reference_type,reference_id,product_id,active,snapshot,source_version,source_occurred_at,source_message_id)
SELECT 'SKU',s.sku,s.product_id::text,s.active,
       jsonb_build_object('sku',s.sku,'active',s.active,'synthetic',true),s.active::int+1,
       now()-interval '3 days',md5('g6-demo-h5:proj-catalog:'||s.k)::uuid::text
FROM _g6_skus s;
INSERT INTO promotions.price_projection(sku,channel_id,snapshot,source_version,source_occurred_at,source_message_id)
SELECT t.sku,'MARKETPLACE',jsonb_build_object('regular_price',t.base_price,'currency','PEN','synthetic',true),
       2,now()-interval '3 days',md5('g6-demo-h5:proj-price:'||t.target_key)::uuid::text
FROM _g6_price_targets t WHERE t.sku IS NOT NULL;
INSERT INTO promotions.stock_projection(sku,availability,snapshot,source_version,source_occurred_at,source_message_id)
SELECT s.sku,
       CASE WHEN sum(b.available)=0 THEN 'AGOTADO' WHEN sum(b.available)<=5 THEN 'STOCK_BAJO' ELSE 'DISPONIBLE' END,
       jsonb_build_object('available_total',sum(b.available),'synthetic',true),2,now()-interval '2 days',
       md5('g6-demo-h5:proj-stock:'||s.k)::uuid::text
FROM _g6_skus s JOIN inventory.stock_balance b ON b.sku_id=s.sku
GROUP BY s.sku,s.k;

-- 6. COMBOS. Mínimo 2 componentes cada uno; dos activos y uno inactivo.
CREATE TEMP TABLE _g6_combos(k text PRIMARY KEY,name text,price numeric,estado text) ON COMMIT DROP;
INSERT INTO _g6_combos VALUES
('CB01','Pack Inicio Running',129.00,'ACTIVO'),
('CB02','Pack Fitness Casa',145.00,'ACTIVO'),
('CB03','Pack Recuperacion Historico',99.00,'INACTIVO');
INSERT INTO combos.combos(id,name,description,combo_price,currency,status,version,created_at)
SELECT md5('g6-demo-h5:combo:'||k)::uuid,name,'Paquete comercial ficticio con componentes reales del seed',price,'PEN',estado::combos.combo_status,2,now()-interval '50 days' FROM _g6_combos;
CREATE TEMP TABLE _g6_combo_items(k text,sku text,qty int) ON COMMIT DROP;
INSERT INTO _g6_combo_items VALUES
('CB01','AF-POLO-DRY-NEG-M',1),('CB01','ALT-BOT-750',1),
('CB02','SN-MAT-YOGA-6',1),('CB02','KM-BAND-MED',1),
('CB03','OP-ROL-FLEX',1),('CB03','OP-ROD-FLEX',1);
INSERT INTO combos.combo_items(id,combo_id,sku,quantity,created_at)
SELECT md5('g6-demo-h5:combo-item:'||v.k||':'||v.sku)::uuid,
       md5('g6-demo-h5:combo:'||v.k)::uuid,v.sku,v.qty,now()-interval '50 days' FROM _g6_combo_items v;
INSERT INTO combos.component_projection(combo_item_id,catalog_deactivated,catalog_observed_at,projected_available,inventory_observed_at)
SELECT ci.id,NOT s.active,now()-interval '2 days',
       (SELECT COALESCE(sum(b.available),0)::int FROM inventory.stock_balance b WHERE b.sku_id=ci.sku),
       now()-interval '2 days'
FROM combos.combo_items ci JOIN _g6_skus s ON s.sku=ci.sku;
INSERT INTO combos.combo_creation_receipts(actor_id,idempotency_key,fingerprint,combo_id)
SELECT md5('g6-demo-h5:actor:comercial')::uuid,'DEMO-COMBO-'||c.k,
       repeat(md5('g6-demo-h5:combo-fingerprint:'||c.k),2),md5('g6-demo-h5:combo:'||c.k)::uuid
FROM _g6_combos c;
INSERT INTO combos.outbox(message_id,event_name,kind,correlation_id,occurred_at,payload,published_at,attempts,created_at)
SELECT md5('g6-demo-h5:combo-event:'||c.k)::uuid::text,'combos.combo.created','event',
       md5('g6-demo-h5:combo-correl:'||c.k)::uuid::text,now()-interval '49 days',
       jsonb_build_object('combo_id',md5('g6-demo-h5:combo:'||c.k)::uuid,'synthetic',true),
       now()-interval '49 days'+interval '3 seconds',1,now()-interval '49 days' FROM _g6_combos c;

-- 7. BULK. Dos importaciones cerradas, una exportacion y fallos historicos.
CREATE TEMP TABLE _g6_files(k text,role text,format text,ref text) ON COMMIT DROP;
INSERT INTO _g6_files VALUES
('F01','ENTRADA_IMPORTACION','CSV','demo://bulk/importacion-septiembre.csv'),
('F02','REPORTE_IMPORTACION','CSV','demo://bulk/reporte-septiembre.csv'),
('F03','ENTRADA_IMPORTACION','CSV','demo://bulk/importacion-noviembre.csv'),
('F04','REPORTE_IMPORTACION','CSV','demo://bulk/reporte-noviembre.csv'),
('F05','RESULTADO_EXPORTACION','CSV','demo://bulk/exportacion-productos.csv');
INSERT INTO bulk.file_manifests(id,role,format,content_ref,metadata,created_at)
SELECT md5('g6-demo-h5:bulk-file:'||k)::uuid,role,format,ref,
       jsonb_build_object('synthetic',true,'environment','local'),now()-interval '40 days' FROM _g6_files;
INSERT INTO bulk.batch_jobs(id,batch_id,input_file_id,report_file_id,status,template_version,correlation_id,total_rows,completed_rows,failed_rows,needs_reconciliation,created_at,owner_sub)
VALUES
(md5('g6-demo-h5:bulkjob:01')::uuid,md5('g6-demo-h5:batch:01')::uuid,
 md5('g6-demo-h5:bulk-file:F01')::uuid,md5('g6-demo-h5:bulk-file:F02')::uuid,'COMPLETED',1,
 md5('g6-demo-h5:bulk-correl:01')::uuid,3,3,0,false,now()-interval '65 days',md5('g6-demo-h5:actor:comercial')::uuid),
(md5('g6-demo-h5:bulkjob:02')::uuid,md5('g6-demo-h5:batch:02')::uuid,
 md5('g6-demo-h5:bulk-file:F03')::uuid,md5('g6-demo-h5:bulk-file:F04')::uuid,'COMPLETED',1,
 md5('g6-demo-h5:bulk-correl:02')::uuid,2,1,1,true,now()-interval '15 days',md5('g6-demo-h5:actor:comercial')::uuid);
CREATE TEMP TABLE _g6_bulkrows(k text,job text,sku text,estado text,required text[],applied text[],failed text,needs bool) ON COMMIT DROP;
INSERT INTO _g6_bulkrows VALUES
('B01','01','AF-POLO-DRY-NEG-M','COMPLETED',ARRAY['CATALOGO','PRICING'],ARRAY['CATALOGO','PRICING'],NULL,false),
('B02','01','ALT-BOT-750','COMPLETED',ARRAY['CATALOGO','PRICING'],ARRAY['CATALOGO','PRICING'],NULL,false),
('B03','01','KM-BAND-MED','COMPLETED',ARRAY['INVENTARIO'],ARRAY['INVENTARIO'],NULL,false),
('B04','02','AF-TRAIL-NEG-42','COMPLETED',ARRAY['CATALOGO'],ARRAY['CATALOGO'],NULL,false),
('B05','02','OP-URBAN-NEG-42','FAILED',ARRAY['CATALOGO'],ARRAY[]::text[],'CATALOGO',false);
INSERT INTO bulk.batch_rows(id,batch_job_id,row_id,status,required_domains,applied_domains,failed_domain,needs_reconciliation,error_code,error_detail,created_at)
SELECT md5('g6-demo-h5:bulkrow:'||k)::uuid,md5('g6-demo-h5:bulkjob:'||job)::uuid,
       md5('g6-demo-h5:bulk-input-row:'||k)::uuid,estado::bulk.row_status,required,applied,failed,needs,
       CASE WHEN estado='FAILED' THEN 'CATALOG_PRODUCT_INACTIVE' ELSE NULL END,
       CASE WHEN estado='FAILED' THEN 'SKU de producto desactivado, no procesado' ELSE NULL END,
       now()-interval '15 days' FROM _g6_bulkrows;
INSERT INTO bulk.row_domain_steps(batch_row_id,domain,status,error_code)
SELECT md5('g6-demo-h5:bulkrow:'||r.k)::uuid,d.domain,
       CASE WHEN r.estado='FAILED' THEN 'FAILED'::bulk.step_status ELSE 'COMPLETED'::bulk.step_status END,
       CASE WHEN r.estado='FAILED' THEN 'CATALOG_PRODUCT_INACTIVE' ELSE NULL END
FROM _g6_bulkrows r CROSS JOIN LATERAL unnest(r.required) AS d(domain);
INSERT INTO bulk.export_jobs(export_id,status,format,output_file_id,completed_at,created_at,owner_sub)
VALUES(md5('g6-demo-h5:bulk-export:01')::uuid,'COMPLETED','CSV',
       md5('g6-demo-h5:bulk-file:F05')::uuid,now()-interval '5 days',now()-interval '5 days'-interval '10 minutes',md5('g6-demo-h5:actor:comercial')::uuid);
INSERT INTO bulk.content_documents(content_id,batch_id,batch_operation_id,content_ref,sha256,byte_length,content_type)
VALUES(md5('g6-demo-h5:content:01')::uuid,md5('g6-demo-h5:batch:01')::uuid,
 md5('g6-demo-h5:bulk:operationid:01')::uuid,'demo://bulk/claim-check-01.json',
 repeat(md5('g6-demo-h5:content:01'),2),420,'application/json');
INSERT INTO bulk.outbox(message_id,event_name,kind,correlation_id,operation_id,occurred_at,payload,published_at,attempts,created_at)
SELECT md5('g6-demo-h5:bulk-event:'||job)::uuid::text,'bulk.import.completed','event',
       md5('g6-demo-h5:bulk-correl:'||job)::uuid::text,md5('g6-demo-h5:bulk-operation:'||job)::uuid,
       now()-interval '14 days',jsonb_build_object('batch_id',md5('g6-demo-h5:batch:'||job)::uuid,'synthetic',true),
       now()-interval '14 days'+interval '3 seconds',1,now()-interval '14 days'
FROM (VALUES('01'),('02')) j(job);
INSERT INTO bulk.inbox(message_id,handler,event_name,correlation_id,payload,result,processed_at,created_at)
VALUES(md5('g6-demo-h5:bulk-receipt:01')::uuid::text,'bulk.import.catalog.result',
       'catalog.bulk.upsert.completed',md5('g6-demo-h5:bulk-correl:01')::uuid::text,
       '{"status":"COMPLETED","synthetic":true}'::jsonb,'COMPLETED',now()-interval '14 days',now()-interval '14 days');

-- 7b. Historial de mensajeria y retry H5 ya terminal, sin pendientes al arrancar.
INSERT INTO taxonomy.outbox(message_id,event_name,kind,correlation_id,occurred_at,payload,published_at,delivery_transport,created_at)
VALUES(md5('g6-demo-h5:tax:event:01')::uuid,'taxonomy.category.updated','event',
       md5('g6-demo-h5:tax:corr:event:01')::uuid,now()-interval '32 days',
       jsonb_build_object(
         'message_id',md5('g6-demo-h5:tax:event:01')::uuid::text,
         'schema_version',1,'occurred_at',(now()-interval '32 days')::text,
         'correlation_id',md5('g6-demo-h5:tax:corr:event:01')::uuid::text,
         'causation_id',NULL,'operation_id',md5('g6-demo-h5:tax:operation:01')::uuid::text,
         'producer','taxonomy-svc','kind','event','name','taxonomy.category.updated',
         'data',jsonb_build_object('category','Ropa de entrenamiento','synthetic',true)
       ),
       now()-interval '32 days'+interval '2 seconds','AZURE_SERVICE_BUS',now()-interval '32 days');
UPDATE taxonomy.outbox_delivery d SET sent_at=o.published_at,attempts=GREATEST(d.attempts,1)
FROM taxonomy.outbox o WHERE d.message_id=o.message_id
 AND o.message_id=md5('g6-demo-h5:tax:event:01')::uuid;
INSERT INTO catalog.inbox(message_id,handler,event_name,correlation_id,payload,result,processed_at,created_at)
VALUES(md5('g6-demo-h5:tax:event:01')::uuid,'catalog.taxonomy.category.updated.v1',
       'taxonomy.category.updated',md5('g6-demo-h5:tax:corr:event:01')::uuid,
       (SELECT payload FROM taxonomy.outbox WHERE message_id=md5('g6-demo-h5:tax:event:01')::uuid),
       'COMPLETED',now()-interval '32 days'+interval '3 seconds',now()-interval '32 days');
INSERT INTO inventory.outbox(event_id,event_type,aggregate_type,aggregate_id,correlation_id,payload,status,published_at,created_at)
SELECT md5('g6-demo-h5:inventory:event:01')::uuid,'inventory.stock.changed','SKU','AF-POLO-DRY-NEG-M',
       md5('g6-demo-h5:inventory:corr:event:01')::uuid,
       jsonb_build_object(
         'message_id',md5('g6-demo-h5:inventory:event:01')::uuid::text,
         'schema_version',2,'occurred_at',(now()-interval '19 days')::text,
         'correlation_id',md5('g6-demo-h5:inventory:corr:event:01')::uuid::text,
         'causation_id',NULL,'operation_id',md5('g6-demo-h5:inventory:operation:01')::uuid::text,
         'producer','inventory-svc','kind','event','name','inventory.stock.changed',
         'data',jsonb_build_object('sku',b.sku_id,'location_id',b.location_id::text,
           'on_hand',b.on_hand,'reserved',b.reserved,'blocked',b.blocked,
           'available',b.available,'estado',dp.status::text,
           'stock_version',b.stock_version,'updated_at',b.updated_at::text)
       ),'PUBLISHED',now()-interval '19 days',now()-interval '19 days'-interval '3 seconds'
FROM inventory.stock_balance b JOIN inventory.dashboard_projection dp USING(sku_id,location_id)
WHERE b.sku_id='AF-POLO-DRY-NEG-M'
  AND b.location_id=md5('g6-demo-h5:location:MIRAFLORES')::uuid;
INSERT INTO inventory.outbox_delivery(message_id,destination,route_version,transport,created_at,next_attempt_at,attempts,sent_at)
SELECT event_id,dest,1,'AZURE_SERVICE_BUS',created_at,published_at,1,published_at
FROM inventory.outbox CROSS JOIN (VALUES('g6.combos.from.inventory'),('g6.promotions.from.inventory')) v(dest)
WHERE event_id=md5('g6-demo-h5:inventory:event:01')::uuid;
INSERT INTO combos.inbox(message_id,handler,event_name,correlation_id,payload,result,processed_at,created_at)
SELECT event_id::text,'combos.inventory.stock.changed.v1','inventory.stock.changed',correlation_id::text,
       payload,'PROCESSED',now()-interval '19 days'+interval '2 seconds',now()-interval '19 days'
FROM inventory.outbox WHERE event_id=md5('g6-demo-h5:inventory:event:01')::uuid;
INSERT INTO promotions.outbox(message_id,schema_version,occurred_at,correlation_id,producer,kind,name,data,created_at,published_at,attempts)
VALUES(md5('g6-demo-h5:promotions:event:01')::uuid::text,1,now()-interval '17 days',
       md5('g6-demo-h5:promotions:corr:01')::uuid::text,'promotions-svc','event','promotions.coupon.consumed',
       '{"coupon_code":"BIENVENIDO10","order_id":"PED-2026-01231","synthetic":true}'::jsonb,
       now()-interval '17 days',now()-interval '17 days'+interval '2 seconds',1);
-- Reconstruccion durable de un reintento de la importacion parcialmente fallida.
INSERT INTO bulk.batch_resume_requests(id,batch_job_id,owner_sub,correlation_id,intent_hash,accepted_response,created_at)
VALUES(md5('g6-demo-h5:bulk-resume:01')::uuid,md5('g6-demo-h5:bulkjob:02')::uuid,
       md5('g6-demo-h5:actor:comercial')::uuid,md5('g6-demo-h5:bulk-resume-corr:01')::uuid,
       repeat(md5('g6-demo-h5:bulk-resume:01'),2),
       '{"state":"ACCEPTED","synthetic":true}'::jsonb,now()-interval '13 days');
INSERT INTO bulk.retry_commands(command_attempt_id,resume_request_id,batch_job_id,domain,family_key,business_operation_id,attempt_number,message_id,previous_message_id,payload_hash,created_at)
VALUES(md5('g6-demo-h5:bulk-retry-command:01')::uuid,md5('g6-demo-h5:bulk-resume:01')::uuid,
       md5('g6-demo-h5:bulkjob:02')::uuid,'CATALOGO','CATALOGO-OP-URBAN-NEG-42',
       md5('g6-demo-h5:bulk-business-op:01')::uuid,2,
       md5('g6-demo-h5:bulk-retry-message:01')::uuid,
       md5('g6-demo-h5:bulk-original-message:01')::uuid,
       repeat(md5('g6-demo-h5:bulk-retry-command:01'),2),now()-interval '13 days');
INSERT INTO bulk.domain_attempts(attempt_id,batch_row_id,domain,business_operation_id,attempt_number,previous_attempt_id,command_attempt_id,status,effect_state,retriable,receipt_message_id,error_code,created_at)
VALUES
(md5('g6-demo-h5:bulk-attempt:01')::uuid,md5('g6-demo-h5:bulkrow:B05')::uuid,'CATALOGO',
 md5('g6-demo-h5:bulk-business-op:01')::uuid,1,NULL,NULL,'REJECTED','NONE',true,
 md5('g6-demo-h5:bulk-original-receipt:01')::uuid,'CATALOG_AUTH_TEMPORARY_UNAVAILABLE',now()-interval '14 days'),
(md5('g6-demo-h5:bulk-attempt:02')::uuid,md5('g6-demo-h5:bulkrow:B05')::uuid,'CATALOGO',
 md5('g6-demo-h5:bulk-business-op:01')::uuid,2,md5('g6-demo-h5:bulk-attempt:01')::uuid,
 md5('g6-demo-h5:bulk-retry-command:01')::uuid,'REJECTED','NONE',false,
 md5('g6-demo-h5:bulk-retry-receipt:01')::uuid,'CATALOG_PRODUCT_INACTIVE',now()-interval '13 days');
INSERT INTO catalog.bulk_retry_command_receipts(command_attempt_id,message_id,batch_id,batch_operation_id,previous_command_message_id,payload_hash,result_message_id,result_payload,created_at,completed_at)
VALUES(md5('g6-demo-h5:bulk-retry-command:01')::uuid,
       md5('g6-demo-h5:bulk-retry-message:01')::uuid,
       md5('g6-demo-h5:batch:02')::uuid,md5('g6-demo-h5:bulk-business-op:01')::uuid,
       md5('g6-demo-h5:bulk-original-message:01')::uuid,
       repeat(md5('g6-demo-h5:bulk-retry-command:01'),2),
       md5('g6-demo-h5:bulk-retry-receipt:01')::uuid,
       '{"status":"REJECTED","code":"CATALOG_PRODUCT_INACTIVE","synthetic":true}'::jsonb,
       now()-interval '13 days',now()-interval '13 days'+interval '3 seconds');
INSERT INTO catalog.bulk_retry_attempt_receipts(attempt_id,command_attempt_id,batch_id,batch_operation_id,row_operation_id,previous_attempt_id,original_attempt_id,receipt_message_id,attempt_number,payload_hash,intent_hash,status,effect_state,retriable,error_code,created_at)
VALUES
(md5('g6-demo-h5:catalog-attempt:01')::uuid,NULL,
 md5('g6-demo-h5:batch:02')::uuid,md5('g6-demo-h5:bulk-business-op:01')::uuid,
 md5('g6-demo-h5:bulk-input-row:B05')::uuid,NULL,NULL,
 md5('g6-demo-h5:bulk-original-receipt:01')::uuid,1,
 repeat(md5('g6-demo-h5:catalog-attempt:01'),2),repeat(md5('g6-demo-h5:catalog-intent:01'),2),
 'REJECTED','NONE',true,'CATALOG_AUTH_TEMPORARY_UNAVAILABLE',now()-interval '14 days'),
(md5('g6-demo-h5:catalog-attempt:02')::uuid,
 md5('g6-demo-h5:bulk-retry-command:01')::uuid,
 md5('g6-demo-h5:batch:02')::uuid,md5('g6-demo-h5:bulk-business-op:01')::uuid,
 md5('g6-demo-h5:bulk-input-row:B05')::uuid,
 md5('g6-demo-h5:catalog-attempt:01')::uuid,md5('g6-demo-h5:catalog-attempt:01')::uuid,
 md5('g6-demo-h5:bulk-retry-receipt:01')::uuid,2,
 repeat(md5('g6-demo-h5:catalog-attempt:02'),2),repeat(md5('g6-demo-h5:catalog-intent:01'),2),
 'REJECTED','NONE',false,'CATALOG_PRODUCT_INACTIVE',now()-interval '13 days');

-- 8. PRICE AUDIT. Eventos correlacionados con Pricing y cambios reales en el historial ficticio.
INSERT INTO price_audit.inbox(id,message_id,handler,event_name,correlation_id,payload,result,processed_at,created_at)
SELECT md5('g6-demo-h5:price-audit-inbox:'||t.target_key)::uuid,
       o.message_id,'price-audit.pricing.price.changed.v1',o.event_name,o.correlation_id,o.payload,
       'PROCESSED',now()-interval '45 days',now()-interval '45 days'
FROM _g6_price_targets t
JOIN pricing.outbox o ON o.message_id=md5('g6-demo-h5:price-event:'||t.target_key)::uuid
WHERE t.target_key IN ('P01','P03','P05','V15A','P11');
INSERT INTO price_audit.price_audit_log(inbox_id,sku,product_id,tipo_precio,precio_anterior,precio_nuevo,variacion_porcentual,tipo_operacion,canal_origen,motivo_cambio,usuario_id,usuario_email,ip_origen,"timestamp",target_type,created_at)
SELECT md5('g6-demo-h5:price-audit-inbox:'||t.target_key)::uuid,t.sku,
       COALESCE(t.product_id,(SELECT id::text FROM catalog.products WHERE sku_base=t.sku),
                         (SELECT p.id::text FROM catalog.products p JOIN catalog.variants v ON v.product_id=p.id WHERE v.sku=t.sku)),
       'REGULAR',round(t.base_price*1.10,2),t.base_price,
       round((t.base_price-round(t.base_price*1.10,2))/round(t.base_price*1.10,2)*100,2),
       'MODIFICACION','MARKETPLACE','Ajuste comercial historico de demostracion',
       'demo-gestor-comercial','gestor.demo@example.invalid','127.0.0.1',now()-interval '45 days','SKU',now()-interval '45 days'
FROM _g6_price_targets t WHERE t.target_key IN ('P01','P03','P05','V15A','P11');
INSERT INTO price_audit.export_jobs(status,formato,filters,record_count,usuario_id,download_url,completed_at,created_at)
VALUES('COMPLETED','CSV','{"channel":"MARKETPLACE","synthetic":true}'::jsonb,5,
       'demo-gestor-comercial','demo://exports/auditoria-precios.csv',now()-interval '3 days',now()-interval '3 days'-interval '3 minutes');

-- Comprobaciones del seed antes de confirmar la unica transaccion.
DO $verify$
BEGIN
  IF (SELECT count(*) FROM catalog.products) <> 16 OR
     (SELECT count(*) FROM catalog.variants) <> 5 OR
     (SELECT count(*) FROM catalog.products WHERE estado='ACTIVO') <> 11 OR
     (SELECT count(*) FROM catalog.products WHERE estado='INACTIVO') <> 4 OR
     (SELECT count(*) FROM catalog.products WHERE estado='BORRADOR') <> 1
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: estados Catalog'; END IF;
  IF (SELECT count(*) FROM promotions.promotions) <> 5 OR
     (SELECT count(*) FROM promotions.coupon_uses) <> 3 OR
     (SELECT count(*) FROM combos.combos) <> 3 OR
     (SELECT count(*) FROM bulk.batch_jobs) <> 2 OR
     (SELECT count(*) FROM price_audit.price_audit_log) <> 5
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: historiales comerciales'; END IF;
  IF (SELECT count(*) FROM inventory.reservations) <> 5 OR
     (SELECT count(*) FROM inventory.inventory_operations) <> 11
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: historiales Inventory'; END IF;
  IF EXISTS (
    SELECT 1 FROM catalog.products p JOIN _g6_seed_products d ON p.sku_base=d.sku
    WHERE (p.estado::text <> d.estado)
  ) THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: estado objetivo de producto'; END IF;
  IF EXISTS (SELECT 1 FROM inventory.stock_balance b WHERE b.available<>b.on_hand-b.reserved-b.blocked)
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: saldo stock'; END IF;
  IF EXISTS (SELECT 1 FROM pricing.prices p WHERE NOT EXISTS
    (SELECT 1 FROM pricing.price_validities v WHERE v.price_id=p.id AND v.price_version=p.price_version))
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: vigencia del precio'; END IF;
  IF EXISTS (SELECT 1 FROM catalog.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM pricing.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM combos.outbox WHERE published_at IS NULL)
    OR EXISTS(SELECT 1 FROM bulk.outbox WHERE published_at IS NULL)
  THEN RAISE EXCEPTION 'SEED_INCONSISTENTE: mensajes historicos sin publicar'; END IF;
END $verify$;
SET CONSTRAINTS ALL IMMEDIATE;
COMMIT;

SELECT 'catalog.products' AS entidad,count(*) AS filas FROM catalog.products
UNION ALL SELECT 'catalog.variants',count(*) FROM catalog.variants
UNION ALL SELECT 'pricing.prices',count(*) FROM pricing.prices
UNION ALL SELECT 'pricing.price_validities',count(*) FROM pricing.price_validities
UNION ALL SELECT 'inventory.stock_balance',count(*) FROM inventory.stock_balance
UNION ALL SELECT 'inventory.inventory_operations',count(*) FROM inventory.inventory_operations
UNION ALL SELECT 'inventory.reservations',count(*) FROM inventory.reservations
UNION ALL SELECT 'promotions.promotions',count(*) FROM promotions.promotions
UNION ALL SELECT 'promotions.coupon_uses',count(*) FROM promotions.coupon_uses
UNION ALL SELECT 'combos.combos',count(*) FROM combos.combos
UNION ALL SELECT 'bulk.batch_jobs',count(*) FROM bulk.batch_jobs
UNION ALL SELECT 'price_audit.price_audit_log',count(*) FROM price_audit.price_audit_log
ORDER BY entidad;
\echo 'SEED DEMO G6 H5: datos sinteticos insertados. Ejecutar validacion y E2E locales.'
