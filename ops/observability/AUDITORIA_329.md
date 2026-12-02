# Trazabilidad acotada · Backend #329

Este registro usa los hallazgos entregados por Marco; no declara otra auditoría exhaustiva ni cierra #329. Estado/HEAD/checks consultados en [audit-pr.json](evidence/audit-pr.json). Las correcciones funcionales quedan en sus PR y responsables.

| Insumo                        | Clasificación y acción                                                                                                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OBS-01 Gateway                | Corregido mediante instrumentación HTTP/Undici única y propagación W3C. La prueba Nest real detectó y eliminó doble header por inyección manual. `X-Correlation-Id` y respuestas se preservan.                                               |
| OBS-02 Catalog                | Los contadores existentes conservan snapshot local y ahora publican `g6.catalog.signals`. No son métricas comerciales ni sustituyen Outbox/Inbox.                                                                                            |
| OBS-03 Mensajería             | Puente Azure público inicializado antes de SDK/app; Diagnostic-Id del SDK, procesamiento con links y decorador común en los ocho consumers. Laboratorio real de 19 colas; no certifica homologación de handlers ni Azure.                    |
| OBS-04 SDK                    | Microsoft Distro 1.5.0 compatible con Node del repositorio; `pg` 8.23.1, Service Bus 7.10.0, NestJS 12 sin cambios. Override HTTP 0.222.0 elimina advisory introducido por dependencia transitoria.                                          |
| OBS-05 Dashboard/alertas      | Workbook, KQL y dos reglas compilables. KQL/esquemas contrastados mediante lectura Azure. Despliegue, ingesta, disparo, notificación y recuperación Azure pendientes de autorización.                                                        |
| Backend #343, Vera            | HEAD `bfc8ef17aee3a5cac2f7c602b66ef7f51a88210c`. Fallo de contenedores/Trivy entregado como insumo; enlaces de checks en JSON. No se incorporó esa rama ni se corrigieron sus defectos. No hay archivos solapados con este alcance al corte. |
| Backend #323, funcional Draft | HEAD `54bb747a55efd1f93a22be2422ad099083336b64`. Solapamiento en Dockerfiles, proxy Gateway, módulos Nest compartidos y package.json; revisar al integrar. No depende de su merge ni copia sus cambios.                                      |
| Frontend #111                 | HEAD `b56d6e754764233aabb492ab0932fc4be3635848`. Fallos de compilación/autenticación y audit High/Critical provistos como insumo y checks fallidos confirmados por lectura. No se reauditaron dependencias ni se modificó Frontend.          |

Incompatibilidades directas encontradas y corregidas: inicialización ESM tardía del puente Azure, doble traceparent al combinar inyección explícita con Undici, y prueba estática de readiness Combos que buscaba el bootstrap en `main.ts`. La implementación conserva el bootstrap en `application.ts`; la prueba mantiene exactamente sus aserciones de exclusión health/ready. Un logging de error libre del relay Pricing se reemplaza por su SafeLogger existente, sin alterar el resultado incierto ni los reintentos.

El emulador no confirmó correctamente la eliminación DLQ mediante receiveMessages/disposición por management. El harness usa suscripción con link abierto, ACK confirmado y posterior peek vacío. Esto no cambia settlement de aplicaciones ni pretende certificar el servicio Azure.

## Regresión tras futuras integraciones

Sobre el SHA integrado, ejecutar:

```powershell
git rev-parse HEAD
npm ci
npm run build:all
npm run test:observability
npm run test -- apps/catalog-svc/src/catalog-telemetry.spec.ts apps/pricing-svc/src/messaging/service-bus.spec.ts apps/price-audit-svc/src/messaging/service-bus.spec.ts apps/inventory-svc/src/messaging/service-bus.spec.ts
npm run test:e2e -- apps/api-gateway/test/routing.e2e-spec.ts apps/api-gateway/test/observability-and-resilience.e2e-spec.ts apps/api-gateway/test/phase1-expanded-transport.e2e-spec.ts
# Licencias aceptadas por el operador del laboratorio:
$env:H6_ACCEPT_EULA='Y'
npm run test:observability:integration
```

Conservar especialmente el orden main→SDK→application, el COPY del paquete local antes de npm ci en ambos Dockerfiles, la inyección única de fetch, la lista de providers de lifecycle y la semántica durable original. Revisar rutas/headers nuevos del #323 contra estas pruebas. Ejecutar CI obligatoria del nuevo HEAD, sin atribuir al SHA integrado los resultados históricos. La integración autenticada G7 y homologación externas se acreditan aparte; JWT/JWKS local no las prueba.
