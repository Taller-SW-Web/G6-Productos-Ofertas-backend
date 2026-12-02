# Diagnóstico y Cierre del Benchmark Comercial C3 de Pricing

**Archivo analizado:** `apps/pricing-svc/test/commercial-batch.benchmark.ts` (`commercial-batch.benchmark.config.ts`)

**Límites normativos preservados:** `poolMax = 2`, `connectionTimeoutMillis = 2000`, `statementTimeoutMillis = 2000`, `idleTransactionTimeoutMillis = 10_000`, `SAMPLE_COUNT = 100`, lotes `1 / 20 / 100` SKU en los 4 canales (`MARKETPLACE`, `CHATBOT`, `RETAIL`, `VENTAS`) y concurrencia `1 / 2 / 4 / 8 / 16`.

## 1. Causa raíz del fallo histórico registrado en `docs/auditoria-funcional/SEGUIMIENTO.md`

En la ejecución histórica sobre `#323` (`PR #323`, sección *Regresiones adicionales*, fila `Benchmark comercial Pricing`: `1 pasó y 2 fallaron`, timeout de `900 000 ms` y `PricingPersistenceError`):

1. **Presupuesto ajustado frente a las 48 400 llamadas secuenciales de `legacyBatch` (Test 1):**
   El caso de equivalencia comercial compara ronda a ronda `service.batch(...)` contra `legacyBatch(...)` (`100` rondas × `4` canales × `(1 + 20 + 100)` = `48 400` llamadas secuenciales `service.sku(...)`). Cada llamada de `legacyBatch` ejecuta 1 consulta HTTP al fixture Catálogo (`delay(4)` ms) + 1 transacción `REPEATABLE READ READ ONLY` con 2 `SELECT` en PostgreSQL (~`15.6 ms` por iteración en loopback Windows Docker = `~755–813 s` aun en un host sin carga). Cualquier contención de CPU/Docker al compartir host con suites Playwright simultáneas empuja la prueba por encima del límite `900 000 ms`.
2. **Origen de `PricingPersistenceError` bajo contención de host (Test 2 / repetición bajo carga):**
   `PricingDatabase` impone `pricingPoolDefaults` (`max: 2`, `statement_timeout: 2000`, `query_timeout: 2000`, `connectionTimeoutMillis: 2000`). Si otra suite concurrente satura el host o Docker PostgreSQL y una lectura `readCandidatesBatch`/`readCandidates` demora `> 2000 ms`, PostgreSQL cancela la consulta con `SQLSTATE 57014` (`query_canceled`) o `pg` dispara `query_timeout` (`clientTimeout = true`), traduciéndose determinísticamente en `PricingPersistenceError` (verificado en `src/persistence/persistence.error.ts`).
3. **Ausencia de ejecución en `performance-g6.yml`:**
   El workflow opt-in `.github/workflows/performance-g6.yml` ejecutaba únicamente `persistence.e2e-spec.ts` (`mide GET individual HTTP de SKU con PostgreSQL desechable`), dejando fuera `commercial-batch.benchmark.ts`.

## 2. Remediación y verificación aislada

- Se conservan intactos `pricingPoolDefaults` (`max: 2`, `2000 ms`), `SAMPLE_COUNT = 100` y las aserciones de equivalencia y SQL (`2 SELECT` + `1 request Catálogo` para el candidato batch de 100 SKU).
- Se instrumenta `commercial-batch.benchmark.ts` para emitir evidencia JSON estructurada (`C3_COMMERCIAL_BATCH`) cuando `G6_PERFORMANCE_OUTPUT` está definido y se amplía el presupuesto del caso comparativo de equivalencia a `1 200 000 ms` para absorber con margen la línea base secuencial `legacyBatch` sin recortar muestras ni relajar timeouts de SQL/pool (`2000 ms`).
- Se integra `pricing_commercial_batch_performance` en `.github/workflows/performance-g6.yml` y `scripts/performance/summarize-selection.mjs` para que la selección `component=pricing` ejecute tanto el perfil individual HTTP como `commercial-batch.benchmark.ts` en entorno PostgreSQL Docker aislado sin contención externa.

## 3. Alcance y límites del PASS acreditado (Run `46749428836`)

- En la ejecución aislada `46749428836` (`d0ccc681`), los 3 escenarios de `commercial-batch.benchmark.ts` y el perfil HTTP individual (`4/4` jobs, `0` errores) corrieron sobre **PostgreSQL 16 en Docker desechable** y un **fixture HTTP de Catálogo en loopback con 4 ms simulados**.
- Las métricas registradas (`100` SKU batch `p50=7.75–7.81 ms`, `p95=8.47–8.80 ms`, `2 SELECT`, `1 Catálogo`; concurrencia `1..16` `p95=455.94..46.89 ms`) acreditan el comportamiento del candidato en laboratorio aislado C3 y **no** equivalen a medición sobre PostgreSQL 17, Gateway real ni carga productiva en Azure. No se repite el benchmark salvo que los cambios definitivos afecten `apps/pricing-svc` o sus dependencias.
