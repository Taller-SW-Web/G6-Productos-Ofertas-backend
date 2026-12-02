# Observabilidad integral H6 · #329 / #330 / #331

Owner: Marco Castilla (`mrcastilla8`). Alcance interno: `IMPLEMENTAR_AHORA`.
Ingesta/despliegue/notificación Azure: `PENDIENTE_CERTIFICACIÓN_AZURE`; esta revisión no escribe en Azure compartido.
No cierra #329 ni certifica homologación G7/G1–G5.

## Runtime y arquitectura

Los nueve `apps/*/src/main.ts` inicializan `@g6/observability` antes de importar dinámicamente `application.js` (el bootstrap existente). El paquete técnico local no contiene dominio, entidades ni imports entre aplicaciones. Nest y sus dependencias se cargan después de registrar el loader ESM. No requiere `NODE_OPTIONS`, funciona con `npm start:<servicio>`, compilación Nest/tsc y las dos imágenes Docker. Se mantiene una promesa de inicialización por proceso y un solo provider de Microsoft OpenTelemetry Distro **1.5.0**; no hay SDK clásico Application Insights. Node cumple el mínimo existente del monorepo; pruebas locales usan **24.22.3**. NestJS 12, `pg` 8.23.1 y Service Bus 7.10.0 permanecen sin cambios.

HTTP servidor/cliente usa instrumentación HTTP de la distro y Undici para `fetch` nativo. El Gateway deja que Undici inyecte **una sola vez** `traceparent` y `tracestate`; añadirlos manualmente produce headers duplicados. `X-Correlation-Id` mantiene su validación y contrato. Gateway anota la ruta contractual; los demás servicios usan la plantilla Express. El propagador acepta solamente W3C Trace Context, sin baggage, credenciales o claims. El valor por defecto de `G6_OTEL_TRUST_INCOMING` depende del rol: **false para api-gateway público**, **true para los microservicios internos**. Gateway crea un trace raíz y decide su sampling local; sampled=1 remoto no puede forzar muestreo. Los servicios internos continúan ese padre, incluso con un ratio local distinto. Un override true en Gateway requiere un ingreso explícitamente confiable, nunca un .env compartido que habilite confianza indiscriminadamente. Este control no concede permisos de negocio. No se modifican JWT, CORS, contratos ni reintentos HTTP.

PostgreSQL usa la instrumentación `pg` de la distro. El procesador previo a los exportadores elimina SQL, parámetros, URLs, usuarios, eventos/errores originales y stacks; conserva duración, sistema, resultado y parentesco. No altera pools, transacciones ni consultas.

Service Bus usa el **puente público** `useInstrumenter(createOpenTelemetryInstrumenter())` una vez tras crear el SDK. Es necesario en ESM porque la distro ya importa `core-tracing` por sus exportadores antes de que los hooks automáticos lo parcheen. La instrumentación Azure automática de la distro se desactiva para evitar duplicación. El SDK 7.10.0 genera `Diagnostic-Id` en las propiedades AMQP y representa procesamiento mediante **span links**, que pueden apuntar a otro trace ID. No se crea `Diagnostic-Id` manualmente ni se alteran envelopes. Un decorador reutilizable de receivers en los ocho servicios añade IDs UUID y cuenta redelivery observado; delega el handler, ACK, abandono y dead-letter sin reintentar ni emitir mensajes. Cubre las 19 entidades contractuales de la configuración existente. El exporter Azure representa links en `_MS.links`; la consulta de trazas también los busca.

Los nueve procesos incluyen servicio, entorno, versión y revisión ACA en los eventos OTel; las trazas incluyen trace/span IDs y las solicitudes agregan correlation ID al span HTTP. Eventos de error agregan atributos allowlisted de método, operación, estado, duración y fase/origen/categoría cuando se conocen. La aplicación Gateway registra cliente técnico solo tras validar JWT y autorización; nunca exporta el token. `upstream_reached=true` se fija solo cuando `fetch` devuelve una respuesta. Los errores HTTP 5xx generan logs OTel de severidad error fuera del pipeline de spans y por tanto no dependen del sampling. La alerta usa esos eventos, no `AppRequests` muestreados. `G6_OTEL_STARTED` evidencia SDK observado, no readiness del servicio.

Métricas: contador y duración HTTP agregados directamente desde cada respuesta (no dependen de sampling), histograma `g6.dependency.duration` para PostgreSQL y Service Bus, contador `g6.messaging.redeliveries` y `g6.catalog.signals`. El productor lógico y el envío SDK se distinguen para no contar dos veces un envío. Las métricas derivadas de spans muestreados describen **muestras observadas**, no totales; ningún ID, SQL o URL es dimensión. `202` conserva su significado de admisión. La exportación es asíncrona; una caída abrupta o `SIGKILL` puede perder señales en cola y el exporter Azure tiene almacenamiento offline desactivado.

Cada módulo Nest registra `onApplicationShutdown` para flush/shutdown con límite configurado. También existe `shutdownTelemetry()` para harnesses y `beforeExit` como respaldo. `SIGKILL` o caída del proceso no garantiza flush. Los errores/configuración inválida de telemetría se informan mediante códigos fijos sin convertir un resultado comercial válido en error.

## Configuración y reproducción

Variables en [.env.example](.env.example), suministradas al entorno **antes** de arrancar Node. Los archivos `.env` de negocio pueden cargarse después: no usarlos para habilitar instrumentación tardíamente.

| Control                                 | Comportamiento                                                 |
| --------------------------------------- | -------------------------------------------------------------- |
| `G6_OTEL_ENABLED`                       | `false` por defecto; solo `true`/`false`                       |
| `G6_OTEL_EXPORTER`                      | `otlp` local loopback o `azure`; exclusivos                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT`           | Loopback HTTP/HTTPS, por defecto `http://127.0.0.1:4318`       |
| `G6_OTEL_SAMPLING_RATIO`                | 0–1; parent-based, respeta padre confiable; defecto 0.1        |
| `G6_SERVICE_VERSION`                    | SHA/image tag real; defecto local, sin inferir SHA desplegado  |
| `CONTAINER_APP_REVISION`                | Revisión ACA que Azure inyecta; defecto local                 |
| `G6_OTEL_ENVIRONMENT`                   | Entorno explícito o `NODE_ENV`                                 |
| `G6_OTEL_LOG_LEVEL`                     | debug/info/warn/error; defecto info                            |
| `G6_OTEL_SHUTDOWN_MS`                   | 100–30000; defecto 5000                                        |
| `G6_OTEL_ATTRIBUTE_LIMIT`               | 16–64; defecto 32; valores hasta 256 caracteres                |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Solo Azure, desde secretos gestionados; sin literal versionado |

OTLP ignora la connection string Azure heredada. Se desactiva SDKStats/Statsbeat para que el laboratorio no envíe telemetría auxiliar a Microsoft. Con exporter Azure, runtime fija `APPLICATIONINSIGHTS_OPENTELEMETRY_RESOURCE_METRIC_DISABLED=true` antes de inicializar el loader para quitar `_APPRESOURCEPREVIEW_` repetido (54.041 filas/24 h en la lectura del 2026-12-02); `service.name/version/revision` siguen en logs, trazas y métricas de aplicación. Azure desactiva exporters OTLP, Live Metrics, performance counters y almacenamiento offline. No habilitar ingesta ni copiar secretos en terminales/reportes sin autorización.

```powershell
npm ci
npm run build:all
npm run test:observability
# Tras aceptar explícitamente licencias Microsoft de emulador y motor SQL:
$env:H6_ACCEPT_EULA='Y'
npm run test:observability:integration
az bicep build --file ops/observability/main.bicep --stdout
# Consultas Azure de SOLO LECTURA; no generan solicitudes comerciales:
./ops/observability/validate-azure.ps1
```

El harness crea un proyecto Compose de nombre aleatorio, PostgreSQL 17, SQL Edge y emulador oficial con las 19 colas. Todos los puertos publicados son loopback y aleatorios. Genera una contraseña efímera, limpia únicamente su proyecto y volúmenes en `finally`. No usa colas, datos ni identidades Azure. SQL Edge se mantiene por compatibilidad local documentada del emulador; no certifica plataforma cloud. El collector de pruebas recibe OTLP/HTTP JSON real y verifica trazas/métricas/logs; [local-collector.yaml](local-collector.yaml) permite observar las tres señales con un collector OTel propio, exponiendo su puerto solo a loopback.

## Workbook, consultas y alertas

Un único [workbook.json](workbook.json), generado por `node ops/observability/build-workbook.mjs`, contiene ocho consultas/vistas y filtros de tiempo, servicio, resultado, trace ID, correlation ID, cliente técnico, operación, revisión, estado HTTP y categoría del fallo. La consulta `incidents.kql` empieza por tiempo/servicio/operación/cliente/estado/categoría y no exige correlation ID. Fuentes reutilizables en [queries](queries). `AppRequests` y las dependencias instrumentadas siguen siendo muestreadas; los eventos 5xx y el contador HTTP custom son independientes del sampler.

Sin registros **no** significa saludable. Inicio SDK sin HTTP se distingue de HTTP disponible y de errores. La ausencia de instrumentación, inactividad y fallo de exportación no se pueden distinguir solo por ausencia de registros: requieren contrastar revisión/configuración desplegada. El Workbook lo indica expresamente, sin inventar un diagnóstico.

[main.bicep](main.bicep) actualiza el Workbook y configura `ContainerAppConsoleLogs` y `ContainerAppSystemLogs` hacia el workspace. `ContainerAppHTTPLogs` se excluye del template por la privacidad de `Path` y `XForwardedFor`. Reutiliza el Action Group existente por ID sin reemplazar destinatarios. ALT-H6-01 es condicional y no se toca salvo `alertsEnabled=true`; ALT-H6-02, 02B y 02C no se declaran como recursos desplegables y permanecen intactas.

| Regla     | Definición                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ALT-H6-01 | Conteo de eventos 5xx no muestreados por servicio desde `AppTraces`; alerta al primer evento, evaluación y ventana de 5 min, Sev 2, auto-resolve y mute 1 h. No depende de una tasa mínima de tráfico. |
| ALT-H6-03 | Alerta de volumen `BilledGB` G6 por 24 h, evaluación horaria, Sev 3, umbral inicial 0,5 GB/d y mute 24 h. Es alerta, no cuota; ajustar tras 7 días de baseline. |
| ALT-H6-02 / 02B / 02C | Reglas DLQ existentes no modificadas por este Bicep. Verificar configuración y estado en Azure antes de despliegue autorizado. |

El template referencia el Action Group `ag-g6-h6-observabilidad` como recurso existente. No lee ni escribe sus destinatarios. `alertsEnabled` y `httpErrorCountThreshold` son parámetros; el valor seguro por defecto conserva las reglas sin cambio y no activa ALT-H6-01.

Control de volumen: lectura solo Azure del 2026-12-02 midió `sum(_BilledSize)=309,342,923` bytes en 24 h (~0,309 GB decimal); `AppDependencies` 191,725,494 bytes, `AppMetrics` 93,132,773, `AppTraces` 23,003,567, `AppRequests` 1,479,145 y `AppExceptions` 1,944. `_APPRESOURCEPREVIEW_` aportó 54,041 de las 134,376 filas `AppMetrics`. El workspace actual conserva 30 días y `dailyQuotaGb=-1` (sin corte diario configurado). No consultamos un costo monetario fiable: `az consumption usage` retornó meter/quantity nulos para ese resourceId. El umbral inicial `ALT-H6-03` de 0,5 GB/d es ~1,6x el volumen facturable observado y solo notifica; revisar tras siete días completos de la nueva configuración, sin fijar cuota. Propuesta de presupuesto: configurar Cost Management con la mediana facturada real de 30 días como presupuesto mensual, notificaciones al 80% y 100%; conservar telemetría y resolver aumentos por fuente, nunca cortar señales críticas automáticamente.

Despliegue de observabilidad **solo después de la aprobación y ventana autorizada**, mediante el workflow protegido existente `.github/workflows/cd-services-azure.yml`. Requiere `destination=chile-shared`, servicio individual por corrida, SHA aprobado, `otel_enabled=true`, `otel_sampling_ratio=0.1`, `observability_alerts_enabled=true`, `certify_observability=false`, `verify_action_group_notification=false`, `AZURE_CHILE_DEPLOY_ENABLED=true` y aprobación del GitHub Environment `azure-h5-chile`. No se permite `service=all` en Chile. Antes del despliegue, el paso integrado `apply-azure.sh` realiza preflight, inspección y what-if; luego centraliza console/system ACA, actualiza Workbook/ALT-H6-01 y comprueba postcondiciones. La certificación se activa en la última corrida del mismo SHA solo después de que los nueve servicios tengan ese SHA; exige nueva aprobación del Environment y consulta el estado con margen acotado de hasta 15 minutos. Si los nueve aún no están desplegados en ese SHA, la certificación da FAIL y el reporte identifica revisiones pendientes.

Para inspección manual sin aplicar recursos, usar en una sesión con Azure CLI autenticada y permisos de lectura:

```powershell
$env:OBS_WHAT_IF_ONLY='true'
$env:OBS_ALERTS_ENABLED='true'
& 'C:\Program Files\Git\bin\bash.exe' ops/observability/apply-azure.sh
```

El modo what-if ejecuta preflight, inspección y `az deployment group what-if` y sale antes de cualquier escritura. La operación de aplicación no se recomienda ejecutar fuera del flujo protegido. El Workflow publica el reporte sanitizado `ops/observability/evidence/generated/azure-certification.json`; fallos de routing, readiness/revisiones, ingesta OTel/metrics/console, Workbook, ALT-H6-01 o alertas DLQ bloquean PASS. Sistema sin evento en la ventana y ausencia de request Gateway producen PARTIAL; el firing/supresión/recuperación efectivos quedan pendientes de ejercicio autorizado. El input protegido `verify_action_group_notification=true` envía una notificación de prueba a los receptores ya configurados en el Action Group y registra solo el estado de Azure; requiere una aprobación del Environment y está en `false` por defecto. HTTP ingress queda `SKIPPED_PRIVACY`. Una falla de despliegue revierte el destino ACA solo si esta ejecución lo cambió; no realiza rollback de imágenes. Para imágenes se conservan los recibos y `reconcile-recovery.sh` del CD existente.
El destino HTTP ingress **se excluye por privacidad**: `ContainerAppHTTPLogs.Path` puede contener parámetros sensibles y `XForwardedFor` incluye IP del cliente; la tabla no admite transformación DCR en ingesta. La alternativa consultable es el evento HTTP sanitizado y las métricas agregadas emitidas por las apps. La consulta Azure actual observó `AppDependencies` dominado por PostgreSQL (24h: Catalog 117.556; Taxonomy 58.150; Pricing 48.450) y `AppMetrics` por `_APPRESOURCEPREVIEW_` (54.041 filas). Hay pollers/workers de 1–5 s en varios bounded contexts; los agregados no atribuyen cada query a un timer específico. No se cambian esos intervalos ni su semántica comercial. Para stdout/sistema, `apply-azure.sh` valida recursos/categorías/cupo, hace what-if, cambia destino a `azure-monitor`, aplica Bicep de forma idempotente y valida postcondiciones. Si falla, restaura `none` solo si era el valor inicial. Una colisión con configuración inesperada bloquea antes de escribir. What-if real de solo lectura (2026-12-02, con `alertsEnabled=true`) predijo crear un diagnostic setting ACA y actualizar el Workbook/ALT-H6-01; 21 recursos existentes fueron ignorados, incluidos Action Group, apps y reglas DLQ. El resultado fue inspección únicamente; no se ejecutó ninguna escritura Azure.

Prueba de 5xx: harness local `/500`, sin ruta de fallo en producción; prueba KQL con datatable en el motor Azure. Prueba DLQ: mensaje artificial en namespace emulado aislado, abandono/redelivery, dead-letter y observación de cola vacía tras disposición. El harness usa un cliente DLQ separado y suscripción con link abierto: exige ACK confirmado y después comprueba la cola vacía; no interpreta timeout como confirmación ni retransmite ciegamente. Disparo, notificación, supresión y recuperación de las **reglas Azure** requieren su despliegue y ejecución autorizados; comprobar historial Fired/Resolved y entrega real del Action Group, no inferirlos de estas pruebas.

## Evidencias y límites

Los JSON versionados en [evidence](evidence/README.md) son históricos: sus comandos locales se ejecutaron sobre un árbol sin commit, por lo que baseSha no acredita el código exacto probado. quality.json enlaza separadamente la CI de la revisión previa; no representa el resultado final de esta revisión. Los reportes nuevos se escriben en evidence/generated/ (ignorado por Git) y solo esos reportes se publican como artefacto observabilidad-<sourceHead>. Identifican checkoutSha, sourceHead, cambios sin commit, run ID y fecha. El resultado definitivo se consulta en el run terminado y su artefacto del SHA evaluado; el PR enlaza los workflows después de terminarlos, sin introducir un SHA autorreferencial en un commit. El grafo contiene solo nombres/atributos sanitizados y IDs sintéticos. No guardar salida SDK cruda ni credenciales. El workflow H6 no usa secretos Azure. Durante estas correcciones el PR permanece Draft; la instrucción explícita de repetir toda la CI se ejecuta mediante workflow_dispatch sobre la rama. Ejecutar CI no equivale a aprobar la propia revisión ni autoriza Ready o merge. Cada suite obligatoria conserva su conclusión independiente para el SHA exacto.

Las pruebas de inicialización usan nueve procesos SDK aislados; la integración comercial instrumentada usa módulos Nest reales Gateway/Catalog, PostgreSQL real, y JWT/JWKS **locales de prueba**, no G7 real ni homologación. Los 19 recorridos de transporte usan SDK/emulador reales; no certifican los 19 handlers de negocio ni la topología desplegada. Las regresiones existentes de Outbox/Inbox/deduplicación/ACK se mantienen y ejecutan separadamente. Las otras siete aplicaciones tienen instrumentación integrada y compilada; esto no certifica su readiness en Azure.

La lectura Azure histórica de la entrega inicial (fecha en evidence/azure-read-only.json) observó nueve ACA `Running`, `minReplicas=1`, namespace Basic Active, App Insights vinculado a `law-g6-apim-chile`, retención 30 días. Difiere del cierre histórico de noviembre; esta tarea no cambió recursos. APIM no se usa ni se presupone operativo.

Fuentes normativas: Docs remoto `6ec7253771e55967c63c2732c87a59bb8efab1f9`, HITO_6/matriz/reparto/plan, ADR/topología y matriz H5, OpenAPI/AsyncAPI `0.7.0-rc.3`, DEC-F-003/009/012 y minimización transversal. Las guías Oracle ya no existen en master: [retiro normativo](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/6ec7253771e55967c63c2732c87a59bb8efab1f9/ops/RETIRO-INFRAESTRUCTURA-ORACLE-VM.md); no se recrea ese runtime. No se modifican reglas de negocio/SPEC, contratos, migraciones ni permisos.

Referencias de compatibilidad: [Microsoft Distro](https://github.com/microsoft/opentelemetry-distro-javascript), [tracing Azure SDK](https://github.com/Azure/azure-sdk-for-js/tree/main/sdk/instrumentation/opentelemetry-instrumentation-azure-sdk), [métricas Service Bus](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-servicebus-namespaces-metrics). Instrumentación HTTP fijada mediante override **0.222.0** para corregir GHSA-3v2p-hm54-8qcq; conservar prueba de sanitización/exportación al actualizar.

## Regresiones de la revisión OBS345

OBS345-01 se comprueba con cinco solicitudes sampled=1 frente a Gateway con sampling=0 y sin override de confianza. También se prueba el flujo Nest real con raíz nueva de Gateway y Catalog con ratio local 0: la decisión sampled del padre interno se conserva hasta PostgreSQL, con correlación y autenticación intactas.

OBS345-03 usa el exporter Azure real del SDK y su protocolo de envelopes contra un receptor HTTPS loopback, con certificado efímero confiado mediante NODE_EXTRA_CA_CERTS y una instrumentation key aleatoria sin recurso Azure. Un preload exclusivo de prueba bloquea TCP no loopback antes de cargar el SDK, incluidos endpoints auxiliares del SDK. No desactiva TLS ni modifica el exportador de producción. Se prueban ingesta local 200, sanitización de solicitudes/logs/excepciones/métricas, ingesta local 503 y escrituras HTTP sin reenvíos. El reporte azure-exporter.json solo declara los resultados efectivamente observados; nunca certifica ingesta o credenciales Azure reales.
