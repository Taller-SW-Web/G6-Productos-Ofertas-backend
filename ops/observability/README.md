# Observabilidad integral H6 · #329 / #330 / #331

Owner: Marco Castilla (`mrcastilla8`). Alcance interno: `IMPLEMENTAR_AHORA`.
Ingesta/despliegue/notificación Azure: `BLOQUEADO_ESPECÍFICO`, pendiente de autorización operativa separada.
No cierra #329 ni certifica homologación G7/G1–G5.

## Runtime y arquitectura

Los nueve `apps/*/src/main.ts` inicializan `@g6/observability` antes de importar dinámicamente `application.js` (el bootstrap existente). El paquete técnico local no contiene dominio, entidades ni imports entre aplicaciones. Nest y sus dependencias se cargan después de registrar el loader ESM. No requiere `NODE_OPTIONS`, funciona con `npm start:<servicio>`, compilación Nest/tsc y las dos imágenes Docker. Se mantiene una promesa de inicialización por proceso y un solo provider de Microsoft OpenTelemetry Distro **1.5.0**; no hay SDK clásico Application Insights. Node cumple el mínimo existente del monorepo; pruebas locales usan **24.22.3**. NestJS 12, `pg` 8.23.1 y Service Bus 7.10.0 permanecen sin cambios.

HTTP servidor/cliente usa instrumentación HTTP de la distro y Undici para `fetch` nativo. El Gateway deja que Undici inyecte **una sola vez** `traceparent` y `tracestate`; añadirlos manualmente produce headers duplicados. `X-Correlation-Id` mantiene su validación y contrato. Gateway anota la ruta contractual; los demás servicios usan la plantilla Express. El propagador acepta solamente W3C Trace Context, sin baggage, credenciales o claims. `G6_OTEL_TRUST_INCOMING=false` reinicia el contexto de entrada; se recomienda en fronteras públicas que no confían en el sampling del llamador. Este control no concede permisos de negocio. No se modifican JWT, CORS, contratos ni reintentos HTTP.

PostgreSQL usa la instrumentación `pg` de la distro. El procesador previo a los exportadores elimina SQL, parámetros, URLs, usuarios, eventos/errores originales y stacks; conserva duración, sistema, resultado y parentesco. No altera pools, transacciones ni consultas.

Service Bus usa el **puente público** `useInstrumenter(createOpenTelemetryInstrumenter())` una vez tras crear el SDK. Es necesario en ESM porque la distro ya importa `core-tracing` por sus exportadores antes de que los hooks automáticos lo parcheen. La instrumentación Azure automática de la distro se desactiva para evitar duplicación. El SDK 7.10.0 genera `Diagnostic-Id` en las propiedades AMQP y representa procesamiento mediante **span links**, que pueden apuntar a otro trace ID. No se crea `Diagnostic-Id` manualmente ni se alteran envelopes. Un decorador reutilizable de receivers en los ocho servicios añade IDs UUID y cuenta redelivery observado; delega el handler, ACK, abandono y dead-letter sin reintentar ni emitir mensajes. Cubre las 19 entidades contractuales de la configuración existente. El exporter Azure representa links en `_MS.links`; la consulta de trazas también los busca.

Los loggers existentes continúan sanitizando. Se añaden servicio/versión/entorno/trace/span en Catalog, Gateway, Pricing, Price Audit, Inventory, Taxonomy y operaciones de Promotions. La instrumentación HTTP publica resúmenes operativos para todos los procesos, incluidos Bulk y Combos. La exportación OTel de logs **no copia mensajes libres**: exporta códigos fijos, IDs UUID opacos y números limitados. No exporta bodies/CSV, JWT, credenciales ni parámetros. `G6_OTEL_STARTED` evidencia SDK observado, no readiness del servicio.

Métricas: duración HTTP automática; estándares Azure cuando se elige ese exporter; histograma `g6.dependency.duration` para PostgreSQL y operaciones Service Bus con outcome, contador `g6.messaging.redeliveries` y `g6.catalog.signals` para los indicadores que ya existían. El productor lógico y el envío SDK se distinguen: no se cuentan ambos como dos envíos. El histograma aporta conteo/suma/duración, incluidos envíos fallidos. Dimensiones permitidas y cardinalidad máxima 128; ningún ID/SQL/URL como etiqueta. Las métricas derivadas de spans muestreados describen **muestras observadas**, no totales comerciales; para backlog/DLQ se usa la métrica del broker. `202` conserva su significado de admisión, sin inventar éxito terminal ni métricas comerciales.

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
| `G6_OTEL_ENVIRONMENT`                   | Entorno explícito o `NODE_ENV`                                 |
| `G6_OTEL_LOG_LEVEL`                     | debug/info/warn/error; defecto info                            |
| `G6_OTEL_SHUTDOWN_MS`                   | 100–30000; defecto 5000                                        |
| `G6_OTEL_ATTRIBUTE_LIMIT`               | 16–64; defecto 32; valores hasta 256 caracteres                |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Solo Azure, desde secretos gestionados; sin literal versionado |

OTLP ignora la connection string Azure heredada. Se desactiva SDKStats/Statsbeat para que el laboratorio no envíe telemetría auxiliar a Microsoft. Azure desactiva exporters OTLP, Live Metrics, performance counters y almacenamiento offline. No habilitar ingesta ni copiar secretos en terminales/reportes sin autorización.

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

Un único [workbook.json](workbook.json), generado por `node ops/observability/build-workbook.mjs`, contiene seis vistas operativas y filtros de tiempo, servicio, resultado, trace ID y correlation ID. Fuentes KQL en [queries](queries). Las tablas son workspace-based: `AppRequests`, `AppDependencies`, `AppTraces`, `AppExceptions`, `AppMetrics`. Las consultas y tipos de columnas se contrastan con el workspace en `validate-azure.ps1`; no se guardan logs remotos crudos. Conteos usan `ItemCount`; percentiles describen muestras observadas.

Sin registros **no** significa saludable. Inicio SDK sin HTTP se distingue de HTTP disponible y de errores. La ausencia de instrumentación, inactividad y fallo de exportación no se pueden distinguir solo por ausencia de registros: requieren contrastar revisión/configuración desplegada. El Workbook lo indica expresamente, sin inventar un diagnóstico.

[main.bicep](main.bicep) crea Workbook, Action Group compartido y exactamente dos reglas, con alertas deshabilitadas por defecto. **No se ha aplicado**.

| Regla     | Definición                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ALT-H6-01 | AppRequests 5xx exclusivamente, porcentaje ponderado por servicio; mínimo de requests y porcentaje obligatorios de baseline aprobada. Evaluación/ventana 5 min, dos evaluaciones incumplidas, Sev 2, auto-resolve, mute 1 h, Action Group compartido. |
| ALT-H6-02 | Namespace Service Bus Basic, `DeadletteredMessages`, dimensión `EntityName`, Maximum > 0 en 5 min, evaluación 1 min, Sev 2, stateful/auto-resolve y Action Group compartido. DLQ real, nunca conteo Outbox.                                           |

El objeto seguro `notificationConfig.emailReceivers` recibe destinatarios autorizados externos al repositorio (`name`, `emailAddress`, `useCommonAlertSchema=true`). La baseline real consultada no contiene solicitudes de los nueve componentes en las últimas 24 h; por eso no hay porcentaje/volumen definitivo ni configuración de destinatarios inventada.

Comando de despliegue **solo para operador con autorización separada**, con parámetros en archivo protegido fuera de Git:

```powershell
az deployment group create --resource-group <RG-autorizado> --template-file ops/observability/main.bicep --parameters @<archivo-protegido.parameters.json>
```

Parámetros obligatorios: `location`, `workspaceResourceId`, `serviceBusResourceId`, `notificationConfig`, `httpErrorPercent`, `httpMinimumRequests`, `baselineEvidence`; `alertsEnabled=true` solo tras aprobación. No requiere desarrollar más código. Para instrumentar una revisión autorizada de ACA, configurar `G6_OTEL_ENABLED=true`, exporter `azure`, versión SHA, entorno, sampling y `APPLICATIONINSIGHTS_CONNECTION_STRING=secretref:<secreto-autorizado>`; ejecutar el flujo CI/CD y revisión vigentes. Este PR no actualiza ACA ni crea reglas.

Prueba de 5xx: harness local `/500`, sin ruta de fallo en producción; prueba KQL con datatable en el motor Azure. Prueba DLQ: mensaje artificial en namespace emulado aislado, abandono/redelivery, dead-letter y observación de cola vacía tras disposición. El harness usa un cliente DLQ separado y suscripción con link abierto: exige ACK confirmado y después comprueba la cola vacía; no interpreta timeout como confirmación ni retransmite ciegamente. Disparo, notificación, supresión y recuperación de las **reglas Azure** requieren su despliegue y ejecución autorizados; comprobar historial Fired/Resolved y entrega real del Action Group, no inferirlos de estas pruebas.

## Evidencias y límites

Resultados de ejecución en [evidence](evidence), con SHA base + indicador de árbol de trabajo; CI produce evidencia sobre el HEAD exacto de revisión. El grafo contiene solo nombres/atributos sanitizados y IDs sintéticos. No guardar salida SDK cruda ni credenciales. El workflow H6 no usa secretos Azure y respeta Draft→Ready. Las suites integrales de CI obligatoria se evalúan por HEAD; un Draft no equivale a CI validada.

Las pruebas de inicialización usan nueve procesos SDK aislados; la integración comercial instrumentada usa módulos Nest reales Gateway/Catalog, PostgreSQL real, y JWT/JWKS **locales de prueba**, no G7 real ni homologación. Los 19 recorridos de transporte usan SDK/emulador reales; no certifican los 19 handlers de negocio ni la topología desplegada. Las regresiones existentes de Outbox/Inbox/deduplicación/ACK se mantienen y ejecutan separadamente. Las otras siete aplicaciones tienen instrumentación integrada y compilada; esto no certifica su readiness en Azure.

La lectura Azure de esta sesión observó nueve ACA `Running`, `minReplicas=1`, namespace Basic Active, App Insights vinculado a `law-g6-apim-chile`, retención 30 días. Difiere del cierre histórico de noviembre; esta tarea no cambió recursos. APIM no se usa ni se presupone operativo.

Fuentes normativas: Docs remoto `6ec7253771e55967c63c2732c87a59bb8efab1f9`, HITO_6/matriz/reparto/plan, ADR/topología y matriz H5, OpenAPI/AsyncAPI `0.7.0-rc.3`, DEC-F-003/009/012 y minimización transversal. Las guías Oracle ya no existen en master: [retiro normativo](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/6ec7253771e55967c63c2732c87a59bb8efab1f9/ops/RETIRO-INFRAESTRUCTURA-ORACLE-VM.md); no se recrea ese runtime. No se modifican reglas de negocio/SPEC, contratos, migraciones ni permisos.

Referencias de compatibilidad: [Microsoft Distro](https://github.com/microsoft/opentelemetry-distro-javascript), [tracing Azure SDK](https://github.com/Azure/azure-sdk-for-js/tree/main/sdk/instrumentation/opentelemetry-instrumentation-azure-sdk), [métricas Service Bus](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-servicebus-namespaces-metrics). Instrumentación HTTP fijada mediante override **0.222.0** para corregir GHSA-3v2p-hm54-8qcq; conservar prueba de sanitización/exportación al actualizar.
