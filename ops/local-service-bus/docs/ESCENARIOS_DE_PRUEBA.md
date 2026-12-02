# Escenarios de prueba para G6 H5

## S0 — Sin backend: transporte AMQP

**Precondición:** docker compose levantado y `http://localhost:5300/health` responde 200; no hay consumidores G6 ejecutándose. `./scripts/Probar-G6Bus.ps1` prueba el piloto. `-TodasLasColas` envía **un mensaje sintético por cola**, recupera por peek-lock, confirma mediante `completeMessage`, registra duración y exporta JSON en `resultados/`.

**Criterio:** 19/19 PASS, sin datos externos, sin llamadas a Azure; evidencia JSON de prueba local del SDK, **no evidencia de efectos comerciales G6**.

## S1 — Catalog -> Pricing (R01)

Con una PostgreSQL de pruebas inicializada y ambos servicios conectados al emulador, producir un evento válido del catálogo según contrato del backend, verificar `catalog.outbox` y la entrega `g6.pricing.from.catalog`, `pricing.inbox` y el estado comercial esperado. Repetir el mismo MessageId y verificar idempotencia.

## S2 — Bulk -> Inventory (R02)

Activar solamente `bulk-svc` e `inventory-svc` y sus flags; publicar una solicitud controlada de ajuste de stock válida. Evidenciar las filas Outbox, `g6.inventory.from.bulk`, Inbox y saldo de stock; después repetir MessageId y confirmar que no hay doble ajuste.

## S3 — Pricing -> Price Audit (piloto)

Activar Pricing y Price Audit, emitir evento contractual. Verificar `g6.price-audit.from.pricing`, Inbox y persistencia de auditoría. Probar una falla temporal y el retry. No usar mensajes `g6.local.smoke` como si fueran eventos comerciales.

## S4 — Reintentos y DLQ

En un entorno aislado y con consumidores controlados, enviar un mensaje de prueba cuya entrega se abandone explícitamente hasta agotar `MaxDeliveryCount=10` y verificar aparición en DLQ (según API del SDK). Conservar evidencias de messageId, deliveryCount y razón de dead-letter. No ejecutar esto en Azure real ni con consumidores funcionales de negocio activos.

## S5 — Validaciones que NO homologan el emulador

RBAC por cola de Managed Identity, expiración real 14 días, resiliencia/latencia bajo Azure y restricciones de infraestructura cloud: probar más adelante en namespace de laboratorio Azure autorizado.
