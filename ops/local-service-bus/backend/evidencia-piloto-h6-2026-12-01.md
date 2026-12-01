# Evidencia del piloto local H6: Pricing → Price Audit

- **Código probado:** `37b9b5b4e673ba2caa6909d56dc10aa034750bca` (antes de añadir este archivo de evidencia; el código del harness probado coincide con ese HEAD).
- **Fecha:** 2026-12-01 (hora local del entorno).
- **Entorno:** Node.js 22.22.3; PostgreSQL 17.11 local en loopback, base ficticia `g6_local`; roles `pricing_dev_login` y `price_audit_dev_login`; Service Bus Emulator local; cola `g6.price-audit.from.pricing` vacía al inicio.
- **Comando:** `node ops/local-service-bus/backend/pricing-audit-piloto-local.mjs` con `NODE_ENV=development`, `G6_H6_REAL_PILOT=1`, flags explícitos del emulador y URLs PostgreSQL locales separadas. Las URLs/password no se conservan en esta evidencia.

## Resultado observado

| Etapa | Resultado | Evidencia observada |
|---|---|---|
| PostgreSQL Pricing | FUNCIONA | `current_user=pricing_dev_login`, `current_database=g6_local`. |
| PostgreSQL Price Audit | FUNCIONA | `current_user=price_audit_dev_login`, `current_database=g6_local`. |
| Cambio de precio por lógica Pricing | FUNCIONA | Mutación real de SKU ficticio `H6PILOT-a832f771-254a-4528-a9e0-67da997362da`; precio resultante 49.95. |
| Outbox | FUNCIONA | La mutación registró el evento; relay real lo tomó. |
| Service Bus Emulator | FUNCIONA | Publicación y recepción reales por `g6.price-audit.from.pricing`; `sent_at=2026-12-01T05:13:59.277Z`. |
| Consumidor Price Audit | FUNCIONA | Runtime/handler real recibió y validó el evento. |
| Inbox/Audit PostgreSQL | FUNCIONA | Inbox=1 y auditoría=1 para el evento/cambio. |
| Idempotencia | FUNCIONA | Replay del mismo `messageId`; handler completó; conteos finales Inbox=1 y Audit=1. |

El harness invoca clases compiladas del servicio real, usa los pools/repositories/runtime reales y el SDK real; no inserta filas artificiales de auditoría ni reemplaza productor, relay o consumidor por mocks. La verificación no fue una llamada HTTP ni utilizó identidad/token G7; por tanto no acredita E2E HTTP autenticado, homologación externa ni Azure cloud.

## Comandos de validación asociados

- `npm run build:pricing-svc` — PASS.
- `npm run build:price-audit-svc` — PASS.
- `npx vitest run apps/pricing-svc/src/g6-local-service-bus-client.spec.ts apps/price-audit-svc/src/g6-local-service-bus-client.spec.ts apps/pricing-svc/src/messaging/service-bus.spec.ts apps/price-audit-svc/src/messaging/service-bus.spec.ts` — PASS, 4 archivos/31 pruebas.
- `node --test ops/local-service-bus/tests/paquete.test.mjs` — PASS, 6 pruebas.
- `npm run typecheck` — PASS.
- `npm run lint` — PASS; reportó warnings preexistentes en archivos ajenos al harness.

No se incluye información de conexión privada ni datos comerciales reales.
