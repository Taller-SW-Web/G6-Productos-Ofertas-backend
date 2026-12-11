# Plan Operativo — Configuración de Ubicaciones por Defecto en Azure (H6)

**Estado:** Documento operativo para ejecución posterior, sujeto a aprobación y merge de los PRs de Backend/Frontend.  
**Restricción:** No ejecutar mutaciones ni despliegues sin autorización explícita. No hardcodear UUIDs en repositorios ni en Frontend.

---

## 1. Objetivo

Asegurar que `catalog-svc` y `bulk-svc` utilicen la **misma ubicación activa autorizada** en Azure Container Apps mediante las variables de entorno:

- `CATALOG_DEFAULT_LOCATION_ID` (en `catalog-svc`)
- `BULK_DEFAULT_LOCATION_ID` (en `bulk-svc`)

Ubicación candidata verificada previamente en Supabase:
- **Código:** `ALM-LURIN`
- **UUID:** `9129b578-631e-1735-8427-b683fb524380`

---

## 2. Pre-verificaciones obligatorias (solo lectura)

Antes de modificar cualquier variable o desplegar revisiones:

1. **Verificar ubicación activa en Supabase (solo lectura):**
   ```sql
   SELECT id, code, name, active, updated_at
   FROM inventory.locations
   WHERE id = '9129b578-631e-1735-8427-b683fb524380'
      OR code = 'ALM-LURIN';
   ```
   - Criterio: `active = true` y coincidencia única de `id` con `9129b578-631e-1735-8427-b683fb524380`.

2. **Inspeccionar variables y revisiones actuales en Azure Container Apps (sin imprimir secretos):**
   ```powershell
   az containerapp show -n catalog-svc -g <RESOURCE_GROUP> `
     --query "{revision:properties.latestReadyRevisionName,env:properties.template.containers[0].env[?name=='CATALOG_DEFAULT_LOCATION_ID'].{name:name,value:value}}" -o json

   az containerapp show -n bulk-svc -g <RESOURCE_GROUP> `
     --query "{revision:properties.latestReadyRevisionName,env:properties.template.containers[0].env[?name=='BULK_DEFAULT_LOCATION_ID'].{name:name,value:value}}" -o json

   az containerapp show -n inventory-svc -g <RESOURCE_GROUP> `
     --query "{revision:properties.latestReadyRevisionName}" -o json
   ```
   - Referencia observada al auditar: `inventory-svc--0000016`, `catalog-svc--0000021`, `bulk-svc--0000013`.

3. **Verificar estado de colas en Azure Service Bus:**
   - Revisar `ActiveMessageCount` y `DeadLetterMessageCount` en:
     - `g6.catalog.from.bulk` / `g6.bulk.from.catalog`
     - `g6.inventory.from.catalog` / `g6.catalog.from.inventory`
     - `g6.inventory.from.bulk` / `g6.bulk.from.inventory`
     - `g6.pricing.from.bulk` / `g6.bulk.from.pricing`

---

## 3. Orden seguro de despliegue y configuración

Para evitar mensajes sin consumidor compatible en `g6.bulk.from.inventory`, desplegar **consumidor antes que emisor**:

1. **Paso 1 — Desplegar `bulk-svc` (consumidor compatible):**
   - Incluye soporte para `inventory.sku.initialization.completed` y `inventory.sku.initialization.rejected` en `g6.bulk.from.inventory`, correlación segura `(correlation_id, sku)` y exigencia de `SKU_INITIALIZATION` + `STOCK_ADJUSTMENT` para stock positivo.
   - Configurar `BULK_DEFAULT_LOCATION_ID=9129b578-631e-1735-8427-b683fb524380` en `bulk-svc`.
   - Esperar a que la nueva revisión esté `Healthy` y con `100%` de tráfico antes de continuar.

2. **Paso 2 — Desplegar `inventory-svc` (emisor):**
   - Incluye ruta adicional `g6.bulk.from.inventory` en `APPROVED_ROUTES` para `inventory.sku.initialization.completed` y `inventory.sku.initialization.rejected`.
   - Verificar que la nueva revisión esté `Healthy` y con `100%` de tráfico.

3. **Paso 3 — Configurar `CATALOG_DEFAULT_LOCATION_ID` en `catalog-svc`:**
   - Si está ausente o distinta, establecer `CATALOG_DEFAULT_LOCATION_ID=9129b578-631e-1735-8427-b683fb524380`.
   - Verificar que la revisión de `catalog-svc` quede `Healthy` y con `100%` de tráfico.

4. **Paso 4 — Desplegar Frontend (Vercel):**
   - Tras aprobar y fusionar el PR de Frontend (corrección de plantilla `tipo=ejemplo` y normalización de Problem Details).

---

## 4. Validación post-despliegue (con SKU nuevo único)

No reutilizar los SKU de prueba previos (`H6-TRAIN-1212-A/B`). Usar un SKU nuevo único por caso:

1. **Caso `stock_inicial = 0`:**
   - Importar plantilla v2 con `stock_inicial = 0`.
   - Verificar que `bulk.batch_jobs.status` termine en `COMPLETED` y `row_domain_steps` muestre `CATALOGO=COMPLETED`, `PRICING=COMPLETED`, `INVENTARIO=COMPLETED`.
   - Verificar en `inventory.stock_balance` fila con `location_id = '9129b578-631e-1735-8427-b683fb524380'`, `on_hand = 0`, `stock_version = 0`.
2. **Caso `stock_inicial > 0`:**
   - Importar plantilla v2 con `stock_inicial = 10` (por ejemplo).
   - Verificar `SKU_INITIALIZATION` + `STOCK_ADJUSTMENT`, saldo `on_hand = 10`, `stock_version >= 1`, y cierre terminal `COMPLETED` del lote.
3. **Monitoreo Service Bus y logs:**
   - Confirmar ausencia de `SKU_LOCATION_NOT_INITIALIZED_YET`, `MISSING_BATCH_ID` o acumulación en DLQ de `g6.bulk.from.inventory`.

---

## 5. Riesgos y plan de rollback

| Riesgo | Mitigación | Rollback |
|---|---|---|
| Emisor (`inventory-svc`) publica `inventory.sku.initialization.*` a `g6.bulk.from.inventory` antes de actualizar `bulk-svc` | Desplegar `bulk-svc` primero (Paso 1) y validar salud antes de `inventory-svc` (Paso 2). | Redirigir tráfico 100% a revisiones previas (`inventory-svc--0000016`, `bulk-svc--0000013`). |
| `CATALOG_DEFAULT_LOCATION_ID` distinto a `BULK_DEFAULT_LOCATION_ID` | Validar igualdad exacta contra `ALM-LURIN` antes y después de aplicar en Azure. | Restaurar env vars previas en Container Apps y redirigir a revisión previa (`catalog-svc--0000021`). |
| Creación manual de producto/variante emite `inventory.sku.initialization.*` hacia `g6.bulk.from.inventory` | `bulk-svc` ignora limpiamente eventos `NOT_BULK` sin DLQ ni error falso. | Sin impacto en BD; rollback estándar de revisión en `bulk-svc`/`inventory-svc`. |
