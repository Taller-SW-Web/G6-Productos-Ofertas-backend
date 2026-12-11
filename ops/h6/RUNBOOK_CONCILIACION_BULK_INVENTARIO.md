# Runbook de Conciliación — Lote B, Saldos A/B y Lotes Pendientes (H6)

**Estado:** Procedimiento `dry-run` y de diagnóstico de solo lectura.  
**Restricción estricta:** No ejecutar `INSERT`, `UPDATE` ni `DELETE` en Supabase producción sin autorización expresa, ventana aprobada y verificación previa de los `SELECT` de elegibilidad.

---

## 1. Contexto de los datos observados

- **Lote B:** `295628b1-8fe2-4fdb-85a5-f64bb7a01e8d` (`PROCESSING` a `2026-12-11T16:58:55Z`, `CATALOGO=COMPLETED`, `PRICING=COMPLETED`, `INVENTARIO=PENDING`, `stockInicial=0`, ubicación nula).
  - **SKU B:** `H6-TRAIN-1212-B` | `operation_id`: `59eb9e31-ea1f-4527-88a4-24912fce0cc1` | `correlation_id`: `0958bf00-ece3-44fd-8c78-9d7992c6cf7d`.
- **SKU A:** `H6-TRAIN-1212-A` | `operation_id`: `f13c8ba6-9431-4190-9799-c7c91aeee60c` | `correlation_id`: `8037a725-7dc5-4d16-9473-62e928bcaa82`.
- **Otros lotes reportados en `PROCESSING`:**
  - `5afc2a53-5a18-4b86-b57a-69dacdf14abd`
  - `f11aaf4f-2866-4ea8-acf8-e4d1f4b5170c`
- **Ubicación candidata activa (`ALM-LURIN`):** `9129b578-631e-1735-8427-b683fb524380` (re-verificar antes de usar).

---

## 2. Consultas `SELECT` de elegibilidad y diagnóstico (solo lectura)

### 2.1 Estado actual de los 3 lotes en Bulk

```sql
SELECT
  b.batch_id,
  b.status AS batch_status,
  b.correlation_id,
  b.total_rows,
  b.completed_rows,
  b.failed_rows,
  b.needs_reconciliation,
  b.created_at,
  b.updated_at,
  r.row_id,
  r.status AS row_status,
  r.required_domains,
  r.applied_domains,
  r.failed_domain,
  s.domain,
  s.status AS step_status,
  s.error_code,
  s.error_detail
FROM bulk.batch_jobs b
JOIN bulk.batch_rows r ON r.batch_job_id = b.id
JOIN bulk.row_domain_steps s ON s.batch_row_id = r.id
WHERE b.batch_id IN (
  '295628b1-8fe2-4fdb-85a5-f64bb7a01e8d',
  '5afc2a53-5a18-4b86-b57a-69dacdf14abd',
  'f11aaf4f-2866-4ea8-acf8-e4d1f4b5170c'
)
ORDER BY b.created_at, r.row_id, s.domain;
```

### 2.2 Intención normalizada durable de los lotes (`bulk.inbox`)

```sql
SELECT
  i.message_id AS batch_id,
  i.correlation_id,
  i.created_at,
  elem->>'rowId' AS row_id,
  elem->>'mode' AS mode,
  elem->>'stockInicial' AS stock_inicial,
  elem->>'defaultLocationId' AS default_location_id,
  elem->'vendibleSkus' AS vendible_skus
FROM bulk.inbox i,
     jsonb_array_elements(i.payload->'rows') AS elem
WHERE i.handler = 'bulk.import.admission'
  AND i.message_id IN (
    '295628b1-8fe2-4fdb-85a5-f64bb7a01e8d',
    '5afc2a53-5a18-4b86-b57a-69dacdf14abd',
    'f11aaf4f-2866-4ea8-acf8-e4d1f4b5170c'
  );
```

### 2.3 Evidencia durable de inicialización en Inventory (`inventory.inventory_operations` + `inventory.outbox`)

```sql
SELECT
  o.operation_type,
  o.operation_id,
  o.correlation_id,
  o.sku_id,
  o.location_id,
  o.status,
  o.result_code,
  o.result_payload,
  o.created_at
FROM inventory.inventory_operations o
WHERE o.operation_id IN (
  'f13c8ba6-9431-4190-9799-c7c91aeee60c',
  '59eb9e31-ea1f-4527-88a4-24912fce0cc1'
)
   OR o.correlation_id IN (
  '8037a725-7dc5-4d16-9473-62e928bcaa82',
  '0958bf00-ece3-44fd-8c78-9d7992c6cf7d'
);

SELECT
  ob.event_id,
  ob.event_type,
  ob.aggregate_id AS sku_id,
  ob.correlation_id,
  ob.status AS outbox_status,
  ob.payload,
  ob.created_at
FROM inventory.outbox ob
WHERE ob.correlation_id IN (
  '8037a725-7dc5-4d16-9473-62e928bcaa82',
  '0958bf00-ece3-44fd-8c78-9d7992c6cf7d'
)
ORDER BY ob.created_at;
```

### 2.4 Estado de A/B en Catálogo e Inventario

```sql
SELECT p.id AS product_id, p.sku_base, p.estado, v.id AS variant_id, v.sku
FROM catalog.products p
LEFT JOIN catalog.variants v ON v.product_id = p.id
WHERE p.sku_base IN ('H6-TRAIN-1212-A', 'H6-TRAIN-1212-B')
   OR v.sku IN ('H6-TRAIN-1212-A', 'H6-TRAIN-1212-B');

SELECT sb.sku_id, sb.location_id, sb.on_hand, sb.reserved, sb.blocked, sb.stock_version, sb.updated_at
FROM inventory.stock_balance sb
WHERE sb.sku_id IN ('H6-TRAIN-1212-A', 'H6-TRAIN-1212-B');
```

---

## 3. Procedimiento `dry-run` y de conciliación controlada (posterior)

### 3.1 Lote B (`295628b1-8fe2-4fdb-85a5-f64bb7a01e8d`)

- **Precondiciones obligatorias:**
  1. `bulk-svc` con el fix B1 desplegado y saludable en Azure.
  2. `SELECT` 2.1 confirma `CATALOGO=COMPLETED`, `PRICING=COMPLETED`, `INVENTARIO=PENDING`.
  3. `SELECT` 2.2 confirma `stock_inicial = 0` y `mode = 'ALTA'`.
  4. `SELECT` 2.3 confirma en `inventory.outbox` un evento `inventory.sku.initialization.completed` con `correlation_id = '0958bf00-ece3-44fd-8c78-9d7992c6cf7d'`, `aggregate_id = 'H6-TRAIN-1212-B'` y `payload->'data'->>'status' = 'INITIALIZED'`.
- **Acción recomendada (replay controlado, sin mutar `batch_jobs` manualmente):**
  - El nuevo enrutamiento en `APPROVED_ROUTES` **no** reenvía retroactivamente mensajes ya emitidos en el pasado. Para el lote B se debe ejecutar un replay controlado e idempotente del **mismo** envelope JSON durable de `inventory.outbox`, conservando exactamente `message_id` (`ob.event_id`), `correlation_id` y `operation_id` originales, hacia `g6.bulk.from.inventory` (por ejemplo, registrando la entrega única `(message_id = ob.event_id, destination = 'g6.bulk.from.inventory')` en `inventory.outbox_delivery` o publicando ese mismo envelope si la entrega ya fue archivada).
  - La idempotencia en `bulk.inbox` (`handler = 'bulk.domain-result'`, `message_id = ob.event_id`) impide efectos duplicados ante reintentos.
  - **Prohibido:** repetir `POST /importaciones`, re-ejecutar Catalog/Pricing, hacer `UPDATE bulk.batch_jobs SET status = 'COMPLETED'` a ciegas o fingir confirmaciones de stock positivo.
- **Verificación posterior:**
  - `bulk.inbox` registra `handler = 'bulk.domain-result'` con `message_id = ob.event_id` y `action = 'SKU_INITIALIZATION'`.
  - `bulk.row_domain_steps` pasa `INVENTARIO` a `COMPLETED`, `bulk.batch_rows` pasa a `COMPLETED` y `bulk.batch_jobs` cierra en `COMPLETED`.

### 3.2 SKUs A y B sin fila en `inventory.stock_balance`

- **Diagnóstico:** Ambos fueron inicializados sin ubicación (`default_location_id IS NULL`), lo cual es válido por SPEC-001 (sin saldo físico). No es un fallo de persistencia.
- **Si se requiere que A y/o B aparezcan en Control de Stock con saldo `0` en `ALM-LURIN`:**
  1. Verificar que `9129b578-631e-1735-8427-b683fb524380` sigue `active = true` en `inventory.locations`.
  2. Confirmar que `SELECT` 2.4 no muestra filas previas en `inventory.stock_balance` para `H6-TRAIN-1212-A` / `H6-TRAIN-1212-B`.
  3. Ejecutar una inicialización autorizada e idempotente de saldo cero (`on_hand = 0`, `stock_version = 0`) en `ALM-LURIN` mediante la ruta/comando autorizado del servicio (con `operation_id` nuevo documentado).
  4. **Prohibido:** insertar unidades ficticias (`on_hand > 0`), escribir directamente en `sku_lifecycle`, o reutilizar sin registro los `operation_id` previos (`f13c8ba6...` / `59eb9e31...`).

### 3.3 Lotes `5afc2a53-5a18-4b86-b57a-69dacdf14abd` y `f11aaf4f-2866-4ea8-acf8-e4d1f4b5170c`

- Ejecutar primero las consultas `2.1` y `2.2` para determinar:
  - Si están bloqueados en `CATALOGO`, `PRICING` o `INVENTARIO`.
  - Si corresponden a `stock_inicial = 0` o `stock_inicial > 0`.
  - Si existen hechos durables en `inventory.outbox` / `pricing` / `catalog` para su `correlation_id`.
- **No asumir** que comparten la misma causa que el lote B ni mutar su estado sin evidencia individual por lote.

---

## 4. Plan de reversión

- Si el replay del lote B detecta conflicto o inconsistencia, `bulk-svc` rechaza con `IDEMPOTENCY_CONFLICT` o `INVALID_INPUT` sin corromper filas ni abrir lotes terminales.
- Cualquier intervención manual en `inventory.stock_balance` debe ejecutarse dentro de transacción explícita con `BEGIN; ... -- verificar SELECT; COMMIT;` (o `ROLLBACK;` ante cualquier desviación de filas afectadas).
