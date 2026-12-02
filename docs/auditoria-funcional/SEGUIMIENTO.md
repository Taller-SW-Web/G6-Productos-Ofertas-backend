# Correcciones de auditoría funcional — 28/11/2026

## Alcance, baseline y gates

Encargo sin issue único: corregir los informes `01`–`14` y `AVANCE.md` de
`docs/auditorias/funcional-vercel`, siguiendo A → B → C → D. Cada prueba local
acredita solo el escenario y revisión ensayados. **Validación local: PASS**.
**GATE_CODIGO=BLOCKED** por revisión técnica/autorización Draft→Ready y CI
integral de los HEAD finales aún pendientes; **GATE_DEPLOY=BLOCKED / NO_INICIADO**.
No se autoriza despliegue, merge ni escritura en
Supabase compartido. Los documentos fuente son originales ajenos a esta rama.

Rama local en ambos repositorios: `trabajo/castilla/correcciones-auditoria-funcional`.
Backend base inicial: `cb2f4b15feb822c6abdc35108ee60e7e16d9d1d1`.
Sincronización posterior por fast-forward: `aff71d96bc92125718d51ba6dca71483356cdc82`.
Frontend base: `02ada63217bfd448c7be621fbadfa6e48a325f64`.
Frontend corregido: `5144ea6b99160251fbc7fdfac9d5b3d38030c551` (primer cierre
`2f02aacc14689bb4ad1568be6d465781de5c5ab7`).
PR Draft nuevos: [Backend #323](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/pull/323)
y [Frontend #111](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-frontend/pull/111).
Docs inicial: `5f30802129ba4bbc0674dcc5878f10065f443118`; comprobación posterior:
`2b1b3dfb88077aadbcacb43a5df88923994f9ea6` (evidencias adicionales, sin cambios al OpenAPI utilizado).
Docs local tiene cambios previos sin commit; no se sobrescriben. Las referencias
normativas actuales se contrastan con `origin/master`, no se dan por actuales
las referencias históricas del checkout. Se preservan todos los archivos previos
no versionados de Backend y Frontend.

PRs preexistentes reutilizados, sin cambiar sus ramas:

- Backend #315 inicialmente abierto, HEAD `e7547f3e21aba23604347027b6f204c9dd575e88`:
  commits `6664511c`, `2a484ba0`, `e7547f3e`; guard humano, unitarias y HTTP.
- Backend #314 inicialmente abierto, HEAD `b2f53ccbc2c1f9e94b824734fa1447e8729a214d`:
  commits `d2be2277`, `6a5da558`; normalización APIM y regresiones XML.
- Frontend #104 Draft, HEAD `37b3a93b2b33d534e64f0dd73b7807fa709bf9eb`:
  Accept específico por operación para preservar el preflight permitido.

La nueva comprobación remota confirmó #314 fusionado a las 11:09:53 UTC y #315
a las 11:10:09 UTC del 28/11. Se incorporaron desde master, junto con #313.
No se hizo merge de PR ni se modificó master en esta ejecución. El diff final
no vuelve a añadir sus guards ni las políticas XML: solo amplía las pruebas
HTTP de Bulk y adapta la invocación local de Azure CLI a Windows. Un conflicto
add/add en la prueba HTTP se resolvió conservando la ampliación local tras
comprobar que el blob original de #315 coincidía exactamente con master.

Los checks consultados de #314 incluían 2 fallidos, 22 cancelados, 52 omitidos
y 28 exitosos; #315 29 exitosos y 1 omitido. Son estados de esos PRs, no de los
parches nuevos. No se pasa ningún PR a Ready sin revisión y autorización.

## Fuentes y decisiones

Arquitectura/seguridad: DEC-F-006 (precio/auditoría), DEC-F-009 (idempotencia),
DEC-F-011 (perfil físico) y DEC-F-012 (contratos/compatibilidad); registro y matriz
de trazabilidad DEC-F; política de seguridad progresiva; OpenAPI humano/M2M.
Para Bulk: ADR-H5 Service Bus Basic, topología, plan de migración, matriz externa,
inventario de mensajes y matriz ejecutable H5. No se añade transporte RabbitMQ.
UX: DESIGN 1.1.0, UXD-001/004/005/009/010/012, guías transversales; se reutilizan
Mantine, FeedbackAlert, SectionCard y los repositorios existentes.

G7 `NimbusFirmadorJws.java` en `Modulo-de-Seguridad-Backend/main` declara y genera
JWT humano RS256 sin `aud`. Justifica #315; no cambia el requisito M2M
`aud=api-productos`. G7 SPEC-06 H-11 dice memoria solamente y reload exige login.
El encargo autoriza expresamente una excepción temporal en G6 para reload:
sessionStorage contiene solo refresco e identidad esperada; G7 vuelve a emitir
identidad/roles antes de montar rutas protegidas. Nunca se restauran permisos
del navegador. La excepción se retira al disponer de un BFF con cookie HttpOnly
y política homologada; revisar antes de certificar D y como máximo el 15/12/2026.
XSS sigue pudiendo leer sessionStorage: no se presenta como protección contra
XSS. No se persisten access JWT, OTP ni contraseñas. Un hash de refresco consumido
en localStorage, serializado por Web Locks, impide reutilización accidental
entre pestañas duplicadas; no es una credencial ni concede permisos.

## Matriz progresiva de incidencias

Estados: CONFIRMADO_EN_CÓDIGO no prueba reproducción en producción. Los síntomas
del navegador provienen de la auditoría original; CORRELACIONADO no prueba causa.
La columna de pruebas se completa únicamente tras ejecutar comandos.

| ID / escenario | Clasificación y causa / supuesto | Archivos / tratamiento local | Antes → después / estado |
|---|---|---|---|
| Global reload / F01 | CONFIRMADO_EN_CÓDIGO: sesión en memoria y redirect antes de restaurar | main, G7Session, sessionPersistence; restauración asíncrona autoritativa | Reload, nueva pestaña, MFA, rotación/race/logout/expiración PASS; archivo auth-general completo PASS |
| BULK-01 | Síntoma funcional original; guard sin aud incompatible confirmado; no identificado emisor del 401 Azure | Reutilizar #315 y completar POST importación/exportación con dobles aislados | 9 HTTP PASS con GET y ambos POST/negativas; no equivale a digest desplegado |
| EXP-01/02 | CONFIRMADO_EN_CÓDIGO: invalidación por rechazo del servicio; GET permite un retry tras refresh | Clientes Bulk/Gateway/Catalog/Promotions/Reads/Taxonomy; no repetir POST | Matriz de 7 clientes × 5 fallos: 35 PASS; Bulk 99 unitarias PASS; navegador amplio y revalidación sin logout PASS |
| Bulk durable / B02 | CONFIRMADO_EN_CÓDIGO: createImportBatch permitía omitir intención; dos lotes históricos identificados sin causa original demostrada | Requerir intención antes de DB; receipt atómico y migración 0010 diferida para nuevas admisiones | 10 PostgreSQL R03/R14 PASS y 38 PostgreSQL 17 PASS; sin escrituras compartidas ni regularización inferida |
| INV-06 / PRI-03 | CONFIRMADO_EN_CÓDIGO: fallback global captura asset ausente; versión/caché de la auditoría no demostrada | vercel.json, RouteErrorPage; 404 de asset y recarga manual sin bucle | Conversor oficial Vercel 6.6.1 + HTTP local PASS: dos rutas profundas HTML/no-store, JS correcto/immutable y chunk ausente 404 sin HTML; regresión de boundary PASS |
| INV-01 | CONFIRMADO_EN_CÓDIGO: enriquecimiento solo bajo filtros de clasificación | apiInventoryAdapter y catalogMetadataResolver: resolver administrativo por lote, resúmenes paginados/cache por usuario; conservar saldos ante caída de Catálogo | 138 adaptadores y 8 hooks PASS; 240 SKU = 3 lotes + 1 página de productos, sin variantes/preparación; incluye producto inactivo |
| INV-02 | CONFIRMADO_EN_CÓDIGO: mapper pone nombre null; ubicaciones publica nombres | Composición con getLocations; mantener magnitudes y fallback explícito | Fixture de composición PASS; no cambiar saldos ni sembrar ubicaciones |
| INV-03 | Presentación ambigua confirmada por auditoría; contrato no filtra KPI por texto/catálogo | InventoryDashboardPage: alcance global en API; alcance mock explícito; alertas no se etiquetan globales | Navegador de inventario PASS; magnitudes no alteradas |
| INV-04 / OTH-01 | CORRELACIONADO: Accept global supera safelist; política no admite Accept en preflight | Reutilizar frontend #104; ingreso APIM coherente como código | Unitarias de cabeceras y navegador aislado PASS; Azure no certificado |
| INV-05 | Candidato de overfetch; 496 no es tasa ni benchmark | listVariantIdentities en endpoint existente; omitir preparación/características para selección | Mismo fixture de 40 productos/240 SKU: 80→40 consultas, mismo orden/identidad; no es benchmark Azure |
| PRI-01/02 | CANDIDATO respecto del síntoma original; callback inestable reproducido de forma aislada | Acotar consulta UI a 20 s, estabilizar callback por clave, cache de targets por identidad | 3 regresiones de callback/race/cancelación/timeout PASS; 166 Pricing PASS; escrituras siempre verifican Catálogo fresco |
| PRI-04 | CONFIRMADO_EN_CÓDIGO: read vuelve a recorrer targets; 429 original no causalidad probada | Cache corta de selección, lectura de identidades sin decoraciones ajenas, cooldown de lectura según Retry-After | 166 Pricing unitarias PASS; navegación y canal PASS; no inferir causa del 429 Azure |
| PRO-01 | CONFIRMADO_EN_CÓDIGO: selección requiere todas las variantes decoradas y no ofrece retry localizado | Identidades sin preparación; retry en selector; conservar selección y no clasificarla como histórica durante caída de Catálogo; Retry-After evita reenvíos de lectura durante espera | Regresión de cooldown PASS; navegador de recuperación PASS, asociaciones originales conservadas |
| TAX-01 | Candidato de segmentación, nunca se infiere QA por nombre | Estado contractual de categoría visible; filtro Activas/Inactivas/Todas, conservar referencias | 111 unitarias Taxonomía PASS; suites de interfaz dentro del navegador amplio PASS; una categoría QA activa no se oculta por texto |
| TAX-02 | CONFIRMADO_EN_CÓDIGO: contador null se presenta como ausencia | Consultar cantidad por fila bajo demanda usando el esquema vigente; no N+1 al abrir lista ni denominador ficticio | 2 regresiones PASS: recuento real del esquema y error recuperable distinto de cero |
| COM-01 | Discrepancia: HEAD ya contiene error arriba del editor, lejos de Agregar componente | Feedback también junto al control, conservar regla de unicidad | Regresión jsdom PASS en suite completa; intentos iniciales tuvieron selectores ambiguos/timeouts, corregidos sin retirar pruebas |
| PA-01 | Nulabilidad legítima; ausencia de actor no acredita sistema | Nombre comercial por lookup acotado/cache, motivo legible, conservar null y UUID histórico | Regresión PASS: 2 asientos/1 lookup, cache compartida por instancia y nulos intactos; no backfill |
| Catálogo peso 0.185 | CONFIRMADO_EN_CÓDIGO: decimalScale=2 redondea visualización del input | VariantFormFields/ProductFormFields; conservar precisión física | Regresión jsdom PASS: 0.185 kg y 12.345 cm, editar imagen conserva peso |
| Catálogo espacios al escribir | CONFIRMADO_EN_CÓDIGO: trim y control directo desde URL pierden texto al escribir | ProductsPage: borrador local inmediato, consulta normalizada con debounce de 250 ms y sincronización de navegación | Regresión de navegador PASS escribiendo tecla por tecla; conjunto Catálogo 20/20 PASS |
| Catálogo identificadores LISTA | CONFIRMADO_EN_CÓDIGO: modo inmutable imprime valorId | VariantFormFields: resolver etiqueta del esquema; conservar ID de la selección sin modificar payload | Regresión jsdom PASS: Color legible y mismo ID inmutable |
| Bulk CSV encabezado inválido | CONFIRMADO_EN_CÓDIGO: scanner solo sintáctico | Validar plantilla v2 en modo API antes de habilitar POST | 99 unitarias Bulk PASS; conserva compatibilidad mock; validación backend sigue autoritativa |
| Bulk borrador / F12 | CONFIRMADO_EN_CÓDIGO: expiración recargaba el contexto y perdía el File | Provider compartido en memoria; RequireSession cierra acceso y permite reautenticación de la misma identidad; logout/cambio de usuario descartan el contexto | Cinco escenarios de navegador PASS: selección/revisión, incierto, respuesta tardía, logout y otra identidad; sin replay ni archivo persistido en disco |
| Seguridad build / CodeQL | Hallazgo High `js/incomplete-url-substring-sanitization` en primer HEAD frontend | Comparación de hostname con punto de dominio y normalización de punto DNS final | Regresión local PASS para ACA, dominio parecido y punto final; resultado remoto del HEAD corregido se verifica por separado |
| Gateway/APIM B03 | #314 normaliza solo validate-jwt 401, no concede permisos | Reutilizar XML/tests; conservar CORS, base, scopes, rate limit | 32 pruebas de artefactos XML/Bicep PASS; políticas efectivas no certificadas |

## Escenarios manuales: tratamiento local y límite de certificación

- Promociones: `campaigns.spec.ts` comprueba alta/edición, fechas de Lima al ir
  al selector y volver, canales, colisiones, selección y cancelación. Se añadieron
  aserciones explícitas de ambas fechas. Prioridad conserva el entero contractual:
  el formulario ya explica que 1 es la mayor prioridad. Estado y vigencia son
  dimensiones distintas; no se cambia ACTIVO por inferir vigencia temporal.
- Combos: unitarias HTTP/intents y `combos.smoke.spec.ts` cubren creación,
  recuperación incierta, conflicto, no replay, selección, cambio/quitar componente,
  disponibilidad, confirmación/foco y retorno. COM-01 añade feedback junto al
  control existente. No se atribuye el 503 de una nota previa a escalado ni se
  añade borrado físico. La auditoría original no envió POST/PUT.
- Catálogo: `catalog.spec.ts`, `catalog-regressions`, `catalog-issue35`,
  `catalog-final-review` y adaptadores cubren CRUD, filtros, esquemas, referencias
  LISTA por ID y navegación. La búsqueda con espacios sí tenía un defecto.
  Tipo→esquema está vinculado por ID; el contrato de tipos no publica una relación
  Categoría→Tipo que permita inventar exclusiones. Se conservan ambos catálogos
  independientes. LISTA admite un valor contractual; no se convierte en array.
  Los enlaces Inicio ahora llevan a Productos.
- Preparación COMPLETED sin imagen: no equivale a activación. La preparación
  refleja inicialización independiente de Pricing/Inventory; `canActivateProduct`
  exige `imageValid`, y sus negativas se ejecutaron en la suite backend. No se
  fuerza una activación ni se confunden ambas condiciones.
- Cancelación: una edición vuelve al detalle de origen y un alta al listado,
  conforme al flujo existente comprobado. La nota previa no demuestra un fallo
  contractual; no se sustituye esta navegación por una regla global nueva.
- Traslados: la bandera de compatibilidad deja montar la UI; el servidor sigue
  exigiendo rol y capacidades `INVENTARIO_TRASLADOS_LEER/RECIBIR` por identidad.
  No se crean grants ni un supuesto endpoint de descubrimiento. Pruebas locales
  cubren 403 sin logout, recepción confirmada seguida de error de presentación,
  conciliación e intención incierta sin segundo POST. La autorización real queda
  para la certificación bilateral de D.
- Taxonomía: las suites recorren altas/ediciones, asociación/desasociación y
  operaciones de baja/reactivación. SEO identifica estado y permite segmentar;
  una categoría QA activa no se oculta por su nombre. El recuento se calcula del
  esquema bajo demanda, sin añadir campos al DTO ni un denominador inventado.
- Price Audit: filtros/paginación/exportación conservan su contrato. Se resuelve
  identidad comercial por lectura/cache; ausencia de actor no se presenta como
  Sistema. Moneda/canal ausentes siguen ausentes; no hay backfill.
- Cupones/Recomendaciones: fixtures de estado vacío, rechazo, referencias
  históricas, permisos y conciliación. No se consumen cupones compartidos.
- Umbrales/Bulk: fixtures de recepción, cancelación, plantilla/archivo inválido,
  MIME/nombre/tamaño, 202→seguimiento→archivo y resultados inciertos. El archivo
  vive solo en memoria, en un provider compartido que conserva selección y revisión
  al reautenticar la misma identidad después de expirar. RequireSession retira
  primero el contenido administrativo. Una admisión pendiente pasa a incierta,
  conserva correlación y descarta callbacks tardíos. Logout y cambio de usuario
  descartan el contexto completo. No se almacena el File en disco ni se reconstruye
  tras una recarga completa; los marcadores por usuario conservan conciliación.
  Ninguna autenticación reenvía una importación automáticamente.

Estos recorridos locales no certifican G7 real, grants, APIM, ACA, Vercel,
mensajería compartida ni homologación externa. Esa evidencia corresponde a D.

## Lotes históricos: lectura, sin regularización

Se consultaron solo metadatos de `bulk.batch_jobs`, filas, inbox y outbox en el
proyecto conectado. No se guardaron credenciales ni payloads comerciales.

| Lote | Correlación | Estado y evidencia del corte |
|---|---|---|
| `f11aaf4f-2866-4ea8-acf8-e4d1f4b5170c` | `cd45e67a-4118-4663-b576-bc1108292e4e` | Creado 07:12:48 UTC, PROCESSING, 1 fila, 0 completadas/0 fallidas, sin admission/inbox de resultado; comando Inventory entregado 07:12:49 UTC |
| `5afc2a53-5a18-4b86-b57a-69dacdf14abd` | `e1f58b24-d476-4dcd-a327-a35b580681ba` | Creado 07:18:10 UTC, PROCESSING, 1 fila, CATALOGO aplicado/INVENTARIO pendiente, sin admission/inbox de resultado; comando Inventory entregado 07:18:11 UTC |

Las operaciones de ajuste son `ebbdd12c-1b7a-46cb-a933-60447e4bdf1b` y
`cf1bc8df-65b5-49e2-9bcb-2889c37b0dc0`, respectivamente, con destino
`g6.inventory.from.bulk`. Esto prueba entrega registrada, no aplicación exitosa.
No se pudo atribuir su creación a un script o digest concreto. Se mantienen
segregados como bloqueo operativo de Castilla: recuperar intención original y
correlación de resultados antes de proponer una regularización aprobada.

## Migración nueva 0010 (no aplicada a Supabase)

Constraint trigger AFTER INSERT, DEFERRABLE INITIALLY DEFERRED: al commit exige
receipt con batch/correlación correctos y cobertura de filas. Aprovecha los índices
existentes de inbox y batch_rows; no hace HTTP ni escanea lotes históricos.
Se verifica con PostgreSQL descartable. La semántica se apoya en
[CREATE TRIGGER de PostgreSQL](https://www.postgresql.org/docs/17/sql-createtrigger.html).

Antes de aplicarla en D: verificar versión/digest de todos los writers, respaldo
y permisos del rol operativo; todos deben guardar receipt en la transacción.
Los registros previos permanecen intactos. El rollback debe conservar receipts
y no publicar comandos de admisiones no confirmadas. La aprobación de un PR de
código no autoriza ejecutar esta migración ni regularizar datos históricos.

## Despliegue y dependencias externas

Consulta ARM de solo lectura confirmó las mismas nueve revisiones/digests del
informe 12. GitHub deployments registra Vercel producción con SHA `02ada632` a
28/11 08:27:31 UTC. Esto no correlaciona imágenes GHCR con master ni certifica
tráfico funcional. No se ejecutó az update/deploy, Vercel deploy ni SQL compartido.

- Castilla / Bulk: recuperar intención original y causalidad
  de los dos lotes históricos; desbloquear regularización solo con evidencia y
  procedimiento aprobado, nunca inventando receipts.
- G7 / coordinación G6: revisar excepción temporal H-11 antes de certificación;
  integración genuina requiere grants y prueba bilateral por operación.
- Infraestructura G6: digests/manifiesto aprobado y políticas efectivas por
  operación se compararán en D tras PASS de C, sin adelantar despliegue.

## Runtime y reinstalación

Validaciones con `npx --yes --package=node@22.22.3 --call "<comando>"`.
El host Node 24.3 no satisface los engines. `npm ci --ignore-scripts` se ejecutó
en ambos repositorios sin cambiar locks: Frontend 282 paquetes, Backend 444,
audit reportó 0 vulnerabilidades. El typecheck inicial sin user-event falló;
la instalación limpia y las comprobaciones posteriores lo resolvieron.

## Unitarias Backend

`node node_modules/vitest/vitest.mjs run --maxWorkers=1 --no-file-parallelism --reporter=dot`:
**2.982 PASS / 106 omitidas**, después de sincronizar `aff71d96`. La ejecución
anterior fue 2.977 PASS / 106 omitidas. Las omitidas requieren entorno explícito;
no se contabilizan como pruebas de persistencia ejecutadas.

## Unitarias Frontend

`npm test`: **817 PASS** en las seis suites, más **35 PASS** de política de release.
Tras los últimos ajustes se ejecutaron además feedback de Catálogo y precisión
física (**8 PASS**) y composición de Inventario (**3 PASS**). Incluyen casos que
se solapan con el total anterior; no se suman para inflar una cifra única.

Baseline auth: 64 PASS. Matriz de siete clientes × cinco fallos: 35 PASS.
Se verifican 401 genérico/TOKEN_INVALIDO, 403, 429, 503 y red sin logout por
fallo incidental; GET/POST_READ pueden recuperar una vez, escrituras no se repiten.

## Integración Backend

`BULK_TEST_POSTGRES=1 CATALOG_POSTGRES_ONLY=1 node node_modules/vitest/vitest.mjs run --config vitest.config.e2e.ts --hookTimeout=120000 --reporter=dot`:
**1.003 PASS / 334 omitidas**, 48 archivos ejecutados y 31 omitidos.
Es la suite amplia previa a la sincronización; se repitieron después los guards
afectados (**15 PASS**) y HTTP Bulk + PostgreSQL R03/R14 (**17 PASS**).
La última ampliación de la migración se verificó con **10 PASS** en R03/R14:
admisión atómica, receipt fallido, receipt ausente/fila distinta/correlación distinta,
legado intacto, consumidor legado cerrado, redelivery y conflicto contradictorio.

## PostgreSQL 17

`node apps/bulk-svc/test/run-admission-postgres.mjs`: **38 PASS**, base descartable
en loopback, migraciones hasta 0010 y limpieza del contenedor. Imagen exacta:
`postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73`.
Un primer intento del harness falló en cinco casos porque una variable de admin
vacía activaba el default localhost:5432; se eliminó esa variable del entorno de
prueba. La revalidación completa pasó. No se usó una URL de despliegue.

## Navegador

`playwright test --workers=1 --reporter=json`: **FAIL inicial**, 662 PASS,
7 fallidas y 8 omitidas de 677. Los fallos quedaron registrados y se corrigieron:
fixture de refresh inválido colocado en casos válidos, expectativa del bloqueo
antiguo de Traslados, CSV antiguo de dos columnas y clasificación histórica
durante indisponibilidad de Catálogo. Ninguna prueba fue retirada.

Revalidación completa de ocho archivos: **134 PASS / 5 FAIL intermedios**.
Los siete fallos iniciales ya pasaron; quedaron cuatro expectativas de códigos
técnicos de Catálogo y la nueva regresión de escritura rápida de búsqueda.
Después de corregir ambas líneas, `playwright test tests/catalog-http-ui.spec.ts
tests/catalog.spec.ts --workers=1 --reporter=line`: **20 PASS / 0 FAIL**.
Los archivos abarcan login/MFA/refresh/logout, 403 sin logout, CSV incierto sin
reenvío, recuperación de alcance, canal de precios y formularios/navegación.

No se declara que la suite completa haya terminado en exit 0 para el HEAD final:
la evidencia combina suite amplia y revalidaciones focalizadas. La CI integral
de la revisión actual sigue pendiente del paso autorizado Draft→Ready.

Último seguimiento F12/CodeQL: `playwright test tests/auth-general.spec.ts
tests/bulk.spec.ts tests/bulk-http.spec.ts --workers=1 --reporter=line` terminó
**56 PASS / 1 FAIL**. Los cinco escenarios F12 y los once Bulk pasaron; falló
1024 px con `apiResponse.text: Response has been disposed` en el fixture de
main.tsx al cerrar el contexto después de logout. El teardown ahora espera
`context.unrouteAll({ behavior: "wait" })` antes de cerrar el proveedor. El caso
se reejecutó tres veces (`--grep 1024px --repeat-each=3`): **3 PASS / 0 FAIL**.
Un intento inicial de F12 tenía un selector de botón para un enlace Volver;
se corrigió el locator y los cuatro escenarios iniciales pasaron antes de añadir
la respuesta tardía. La última suite Bulk unitaria volvió a pasar **99/99**. Después de aislar los
datos del proveedor G7, `--grep F12` volvió a pasar **5/5**, incluido el resultado
tardío y aislamiento de otra identidad.
Build API/tsc, lint y assets se repitieron después del cambio de provider: PASS.

## Compilación

Backend `npm run build:all`: PASS. Frontend `npm run build` con modo API y orígenes
explícitos APIM/G7: PASS, 7.532 módulos. No se construyó ni publicó imagen OCI.
Advertencia de bundle existente: import dinámico/estático de seoRepository.

## Tipos

Backend `npm run typecheck`: PASS después de sincronizar master.
Frontend `tsc --noEmit` incluido en el último build API: PASS. Se corrigieron
errores de tipos de pruebas nuevas con narrowing explícito, sin any/ts-ignore.

## Lint y formato

Backend `npm run lint`: PASS con advertencias preexistentes. Frontend
`npm run lint`: PASS sin errores. Prettier de los archivos Bulk afectados: PASS.
`git diff --check` y `git diff --cached --check`: PASS.

## APIM

`python -m unittest discover -s ops/azure/apim/tests -p test_apim_artifacts.py`:
**32 PASS**, compilación Bicep local incluida. Quedan advertencias existentes de
estilo Bicep; no se ejecutó az deployment/create/update ni se aplicaron policies.

## Assets

`node --test scripts/build-vercel.test.mjs`: **7 PASS**.
`npm exec` con `@vercel/routing-utils@6.6.1` y `scripts/check-vercel-assets.mjs`:
PASS del conversor oficial y fixture HTTP sobre el último dist: rutas profundas,
MIME JavaScript, cache y 404 sin HTML. Boundary: PASS de recuperación manual,
conservación de destino y ausencia de bucle de recarga.

## Gate formal y revisión

Los cambios quedan en Draft. [AGENTS.md](../../AGENTS.md) exige: «Solo pasa el PR
a Ready for Review cuando se haya comunicado que la revisión terminó
satisfactoriamente y exista autorización para continuar». También difiere las
suites pesadas a Ready y exige checks obligatorios de la revisión actual.
No se sustituye esa revisión por la aprobación de la implementación propia.

Por ello GATE_CODIGO permanece BLOCKED para promoción, aunque las comprobaciones
locales detalladas hayan pasado. La siguiente acción es revisión de los PR,
decisión sobre la excepción temporal G7 H-11 y autorización de Ready; después,
CI integral para esos HEAD. No se inició Fase D. La selección completa conserva
una frontera de rendimiento descrita en [la propuesta de lectura](PROPUESTA_LECTURA_SELECCION.md).

## Seguimiento de seguridad y CI Draft

En el primer HEAD frontend, CodeQL detectó una comparación de dominio incompleta.
Se corrigió con frontera de punto y normalización del punto DNS final, sin
desactivar la regla. CodeQL pasó en `e2d27d32`. Gitleaks detectó después dos
apariciones de un JWT ficticio preexistente porque una edición del proveedor
lo incluía en líneas del diff. Se restauró esa línea original y se separaron
los datos de identidad del fixture, sin exclusión ni relajación del escáner.
La validación remota definitiva se consulta en el PR para el SHA final.

Backend `ffb016b02bbd076959741925ad4d566cd36f1eac` pasó Gitleaks, CodeQL,
integración Bulk–Catalog PostgreSQL 17 y E2E integral Bulk. El siguiente commit
backend modifica únicamente este seguimiento y el inventario de evidencia;
los nueve blobs de código ensayados permanecen idénticos. Los checks de ese
commit se registran en #323; no se extrapolan a la CI integral diferida por Draft.

## Remediación de la auditoría independiente del 29/11/2026

El punto de partida fue Backend #323 en `a1e90412aca41cfb988db5ac3860b742aae823ae`
y [Frontend #111](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-frontend/pull/111)
en `5144ea6b99160251fbc7fdfac9d5b3d38030c551`. Backend se sincronizó con
`49059de5ebeb9581e745314e12c3b7a4051e9e68`, que contiene #327.
Owners primarios para revisión: Bulk (Castilla), Pricing (Vera), Catálogo (Poma),
Inventario (Taco) y arquitectura de integración para el ingreso HTTPS.

| Hallazgo | Resultado y límite de la evidencia |
|---|---|
| INT-01 | Frontend alinea rewrite, resolver y build API con Gateway HTTPS directo. Siete pruebas de configuración y conversión local oficial de Vercel verificaron rutas profundas, JS, caché y 404 de chunks. |
| PRI-01 | En el HEAD auditado, Chromium observó 40 lecturas de variantes al abrir un fixture de 40 productos y 240 SKU. El candidato consulta una página y un precio al entrar, y carga variantes del producto elegido bajo demanda. Dos escenarios con catálogo de una y varias páginas verificaron 25 segundos de reposo y manejo acotado de 401/429/503. El síntoma histórico de un bucle infinito no quedó reproducido. |
| PRI-02 | PostgreSQL descartable recuperó el pool de dos conexiones después de cerrar las dos transacciones ociosas. La prueba registra saturación, rollback y reutilización tras el límite de 10 segundos. |
| BULK-EXP-01 a 07 | El adaptador HTTP del laboratorio decodifica DTO publicados, usa `requested_at` en Pricing y consolida por SKU y ubicación. Las lecturas tienen selección propia por trabajo. Las versiones de conjunto ausentes se registran como nulas. El adaptador y el generador se probaron para 0, 1, 101 y 500 productos. Una lectura independiente del OOXML cotejó 202 filas contra el CSV. |
| BULK-IMP-01 | R03/R14 y autenticación HTTP pasaron 19 pruebas. El runner de admisión comprobó persistencia y migración 0010 en PostgreSQL 17 descartable. En la prueba de navegador con el stack aislado, un CSV llegó a `COMPLETED` y recibió confirmación de Catálogo, Pricing e Inventario. |
| SEC-01 y CI-01 | La revisión y la CI integral se tramitan sobre los HEAD candidatos. El G7 aislado permite verificar rotación y navegación durante las pruebas. La política temporal de refresh por pestaña conserva su revisión externa de seguridad. |

**Estado histórico anterior a la decisión de la sección 9.** Catálogo e Inventario deben
publicar las operaciones autorizadas para enumerar productos activos con variantes
y leer saldos físicos por ubicación. G7 debe confirmar la identidad del worker,
la audiencia y el permiso de cada operación. El módulo devuelve
`503 SERVICIO_NO_DISPONIBLE` sin admitir un trabajo mientras falte esa fuente.
Los fixtures autorizados verifican el adaptador y la salida local. La homologación
externa y la disponibilidad en el entorno operativo quedan pendientes.

La verificación local usa credenciales de prueba, PostgreSQL descartable y
transporte H5 aislado. El transporte aislado no acredita Azure Service Bus real.
La configuración de Azure, Supabase productivo y los estados Ready y merge
quedan fuera de este trabajo.

## Reauditoría Vera del 29/11/2026 · V-01 a V-06

Puntos de partida en Draft: Backend #323 en `d83954d469b010c9d2ce72e00b7e023e44879f3a`
y Frontend #111 en `ff79d9af24ba35620a795b0ba7cd0eac03edee4e`.
La autorización del líder en la sección 9 sustituye el bloqueo histórico de
credenciales para el tramo Bulk → Catálogo/Pricing/Inventario. El contrato privado,
la rotación y los límites están en [Contrato de exportación interna](CONTRATO_EXPORTACION_INTERNA_G6.md).

| Hallazgo | Evidencia local | Límite |
|---|---|---|
| V-01 | Bulk identifica 503 antes de admitir. Gateway conserva el type versionado solo en el POST de exportación y el navegador libera la intención. Las unitarias verifican que 503 genérico y timeout no provoquen otro POST. | Si se pierde el export_id, la API publicada carece de conciliación de exportación por correlación. La intención incierta se conserva. |
| V-02 | Chromium abre /precios con 40 y 101 productos, carga variantes únicamente bajo demanda y comprueba 25 s sin solicitudes nuevas. Otro escenario verifica edición, programaciones, histórico y las dos rutas de importación con lecturas puntuales y reposo. | Laboratorio con respuestas controladas; las escrituras mantienen sus comprobaciones frescas. |
| V-03 | PostgreSQL 17 descartable verifica cola de espera con dos conexiones ocupadas, timeout, rollback, liberación de locks y 12 lecturas concurrentes tras recuperar el pool. | El límite máximo sigue siendo dos. No se extrapolan latencias del laboratorio al entorno de operación. |
| V-04 | El stack con los cuatro servicios y Gateway valida JWT G6 de corta duración. Solicitudes desde Chromium llegan a COMPLETED y descargan CSV/XLSX para 0, 1, 101 y 500 productos. Se verifican precios al corte, variante activa y saldos de dos ubicaciones. Se deniega la ruta por Gateway y se rechaza G7 en la ruta interna. | Ingress y TLS operativos requieren verificación externa. El laboratorio utiliza PostgreSQL descartable y Storage privado aislado. |
| V-05 | Pricing cubre cada SKU con precio o ausencia explícita. Bulk valida la paginación y detecta duplicados al consolidar. Devuelve marcas reales de observación, conserva versiones de dataset vacías y falla ante deriva detectable o dependencia inválida. | El consolidado es observado. Las fuentes no exponen un snapshot de conjunto. |
| V-06 | El enlace directo usa presencia real de variantes y nombre del padre cuando Catálogo lo publica. | Validación de tipos y flujos de Pricing. |

Comandos reproducibles desde los worktrees correspondientes:

- Backend `npm test` (en Windows, OpenSSL en PATH), `npm run typecheck`,
  `npm run build:all`, `npm run lint` y `git diff --check`.
- Backend `PRICING_TEST_POSTGRES=1 npm run test:e2e -- apps/pricing-svc/test/pricing-pool.postgres.e2e-spec.ts`.
- Frontend `npm test`, `npm run typecheck`, `npm run lint` y `npm run build` con
  `VITE_DATA_MODE=api`. Para las pruebas de red, `npx playwright test tests/auth-general.spec.ts --grep 'Pricing .*|rutas secundarias'`.
- Frontend `npx playwright test -c playwright.bulk-export.config.ts`
  y `npx playwright test -c playwright.bulk-preadmission.config.ts`.
  Ambos requieren `G6_BACKEND_ROOT` y `G6_DOCS_ROOT` locales y Docker.
  Los informes se escriben en `test-results/bulk-export-results.json` y
  `test-results/bulk-preadmission-results.json`.

Revisión técnica de Catálogo (Poma), Inventario (Taco) y Pricing (Vera) pendiente.
La CI obligatoria se evalúa al autorizar Ready. Los jobs de Draft por sí solos
no acreditan el gate integral, el transporte Service Bus externo ni el despliegue.
# Reauditoría integral de Backend #323 y Frontend #111

La línea base verificada fue Backend `5b850c46a4a08b733e22771f3971e16d28ab6a6f`, Frontend `6ef1cbb99c27858deb1bbcef3c9e5cabfdea1fbe` y Docs `06c2065a239b6c5b6d83209bb9a4d96a050389e0`. Los PR siguen en Draft. La verificación local usa credenciales sintéticas, PostgreSQL descartable, un proveedor G7 aislado y mensajería de laboratorio.

## Hallazgos de esta revisión

| ID | Causa raíz y corrección | Prueba o límite de certificación | Estado |
|---|---|---|---|
| INT-01 | El trabajo de exportación carecía de identidad de admisión. Migración 0011, `bulk.repository.ts`, `bulk-export.service.ts` y el Gateway guardan y consultan dueño y correlación. El consumidor conserva esa referencia por formato y reintenta solo mediante acción explícita. | `bulk.repository.integration.spec.ts` y `bulk-export.isolated.spec.ts` verifican un trabajo con POST concurrentes, consulta anterior al commit, conflicto de formato, 404 de otro dueño y recuperación tras perder la respuesta y recargar, con un solo POST desde Chromium. El contrato público candidato sigue sujeto a revisión. | Verificado localmente. Revisión del contrato pendiente |
| CI-01 | El workflow de Backend tomaba Frontend de master. Backend #323 y Frontend #111 resuelven el HEAD del PR par y registran los tres SHA que usaron. | Los metadatos de ejecución permiten cotejar ambos candidatos y Docs. Pendiente ejecución remota de la revisión definitiva. | Implementado. Ejecución remota pendiente |
| CI-02 | Faltaba el trigger diferido 0010 en las dos preparaciones especializadas. Se incluyen 0010 y 0011 en orden y los runners de ambiente real cargan ambas. | `tests/h5/run-bulk-postgres17.mjs` y laboratorio Frontend. Se preserva la fixture de upgrade histórico de mensajería. | Migraciones verificadas localmente |
| CI-03 | Los workflows usaban Docs anterior al retiro de APIM. Se fijó Docs #156 fusionado y se verificó que el blob de OpenAPI conserve la versión homologada. | `check-h5-contracts.py` verificó 156 operaciones HTTP, 19 canales y 32 mensajes. Los validadores de Taxonomía y Combos verificaron 42 y 7 operaciones. | Contratos verificados localmente |
| CI-04 | La evidencia previa mezclaba ejecuciones y omitía suites por Draft. Se conservan informes JSON, JUnit, HTML y trazas por laboratorio y se rechazan resultados con omitidos, fallos o reintentos. | La ejecución preliminar detectó además interferencia entre laboratorios por un manifiesto local compartido. Cada puerto conserva ahora su propio manifiesto y su traza. CI integral sujeta a la política Draft. | Parcial. CI integral pendiente |
| PRI-01 | La pantalla API ofrecía un alta de archivo sin contrato operativo. Ahora distingue consulta de lotes, alta por Bulk y edición individual. El arnés registra tráfico y reposo en las rutas secundarias. | `tests/auth-general.spec.ts` y los recorridos conectados de edición. El contrato de actualización masiva vigente de Pricing precisa aprobación de Docs y G6. | Verificado localmente. Alcance de importación delimitado |
| PRI-02 | El máximo de dos conexiones protege el presupuesto existente. La saturación se mide separada de las lecturas de negocio y de la recuperación posterior. | `pricing-pool.postgres.e2e-spec.ts` y `commercial-batch.benchmark.ts`. Capacidad en ambiente compartido pendiente de medición autorizada. | Parcial. Benchmark comercial fallido |
| BULK-01 | Faltaba una decisión temprana para stock positivo sin ubicación. Se rechazan CSV y XLSX antes de Storage y se persiste un rechazo R10 cuando la ubicación configurada es inexistente o inactiva. | `bulk-svc.http.spec.ts` y `absolute-stock-adjustment.service.spec.ts`. El caso con ubicación válida se comprueba en el recorrido real de ambos formatos. | Verificado localmente |
| BULK-02 | El padre puede cambiar entre páginas. Catálogo lo desactiva al quitar su última variante. La exportación termina con error explícito si detecta un padre activo sin SKU vendible. | `catalog-domain.spec.ts` y colección mixta en `http-bulk-export-source.spec.ts`. Archivo sin contenido parcial publicado. | Verificado en prueba enfocada |
| BULK-03 | Bulk pedía variantes por producto y escaneaba todo Inventario. Se consultan variantes por hasta 100 padres, saldos por hasta 100 SKU y dos trabajos simultáneos por proceso. | `http-bulk-export-source.spec.ts` mide solicitudes, p95 y memoria para 500, 5 000 y 10 000 productos. Prueba integral PostgreSQL hasta 500. | Verificado. Volumen superior a 500 en proveedor HTTP aislado |
| INV-01 | El enriquecimiento paginaba todo Catálogo, categorías y marcas. Reutiliza el resolver batch de SKU, consultas puntuales y caché acotada por identidad. | `catalogMetadataResolver.spec.ts` verifica llamadas, aislamiento y degradación cuando falla Taxonomía. | Verificado en pruebas enfocadas |
| SESS-01 | El marcador de uso quedaba indefinidamente. Renovación y restauración controlan vencimiento y purga bajo Web Locks, con fecha límite por pestaña. La CSP limita scripts al origen de la aplicación. | `http-contracts.real.spec.ts` y comprobación estática de headers. La aceptación del mecanismo temporal y el plan de sesión definitivo corresponden a G7 y Seguridad G6. | Control local verificado. Aceptación externa pendiente |
| DEP-01 | Ingress privado, TLS, secretos y digests son propiedades del ambiente conectado. | [Lista de verificación para el entorno conectado](CONTRATO_EXPORTACION_INTERNA_G6.md#verificación-pendiente-en-ambiente-conectado). Pendiente autorización del líder G6. | Verificación de ambiente bloqueada por autorización |
| DATA-01 | Catálogo e Inventario se observan durante la lectura y Pricing se consulta al corte de solicitud. La UI y el contrato muestran esa distinción. | Validación de fechas en CSV/XLSX y detección de paginación inconsistente. La lectura puede reflejar cambios concurrentes que conserven totales e identidades. | Semántica verificada en laboratorio |
| FE-01 | La configuración de producción se acredita de forma independiente. Se comprueban localmente las reglas del Gateway directo, headers de SPA, CSP y assets ausentes. | `scripts/build-vercel.mjs` y `scripts/check-vercel-assets.mjs`. Habilitación administrativa y cabeceras de producción pendientes de autorización. | Build verificado localmente |
| DOC-01 | El comentario de Bulk atribuía a G7 las lecturas del worker. Se alinea con JWT interno G6 y almacenamiento privado. | `bulk-svc.module.ts` y contrato privado actualizado. | Documentación alineada |
| COV-01 | La suite de ocho módulos cubría recorridos principales. Se amplían la conciliación real y controles negativos de Bulk, detalle de Price Audit y edición y desactivación de Combos. | El stack principal ejecutó sus 17 casos. Las suites complementarias y sus omisiones se registran por separado. Las acciones secundarias requieren sus propias pruebas antes de cerrar la cobertura. | Parcial. Acciones secundarias pendientes |

## Regresiones adicionales y resultados registrados

- **Combos.** La interfaz enviaba JSON vacío al desactivar. El contrato declara un POST sin cuerpo y Gateway rechazaba el tipo de contenido con HTTP 400. El adaptador ahora emite el POST contractual y una prueba comprueba su forma. El rerun verificó la edición y desactivación mediante React y una lectura independiente del registro persistido.
- **SEO de categorías.** La API devuelve `ACTIVO`, `INACTIVO` y `PENDING_DEACTIVATION`. El adaptador descartaba los dos primeros en el listado y perdía el último en el detalle. Se valida la identidad en listado, consulta y edición. La pantalla muestra la baja en evaluación y distingue el valor administrativo de la publicación.
- **Gateway.** El snapshot anterior omitía dos lecturas administrativas de Pricing. Se incorporan ambas desde Docs post-#156 y se verifican los requisitos ya aplicados por el runtime para `GESTOR_COMERCIAL`, correlación y errores técnicos. La ampliación candidata de Bulk se comprueba como una extensión explícita.
- **Selección de Pricing.** Las acciones de edición, programación e histórico dependían del estado del URL. Si el producto era el predeterminado, el enlace perdía su identidad y volvía a seleccionar desde Catálogo. Las acciones conservan el objetivo y canal de la consulta confirmada.
- **Selector de Catálogo.** El aviso de esquema asíncrono cambiaba la posición de los controles mientras estaba abierto el selector de categoría. La creación conserva la posición de los controles y muestra el estado del esquema junto a la acción de guardar.
- **Laboratorios de navegador.** Los servidores Vite contemporáneos compartían los archivos precompilados. Los laboratorios usan cachés independientes. El escenario largo de Catálogo conserva todas sus aserciones con un presupuesto de 90 segundos.
- **Autenticación de Promociones.** La suite dedicada conservaba expectativas anteriores a la restauración temporal por pestaña y al bloqueo administrativo de React. Comprueba ahora una renovación al recargar, borrado al cerrar, ausencia de credenciales persistentes, denegación UI sin solicitudes y el 403 independiente del Gateway.
- **Traslados y reservas.** La prueba de Inventario recibe cinco unidades desde React, verifica el traslado tras recargar y comprueba el saldo de destino en PostgreSQL. La segunda ubicación expuso una ambigüedad del fixture transversal. Las dos reservas del recorrido indican ahora su ubicación de origen según el contrato.

| Ejecución | Resultado registrado | Artefacto |
|---|---|---|
| PostgreSQL 17, Bulk, 0010 y 0011, roles separados | 39 pasaron, cero fallos y cero omitidos | `backend-postgres-final.json` |
| Bulk exportación en Chromium y PostgreSQL 17 | 6 pasaron, cero fallos y cero omitidos. CSV/XLSX hasta 500 productos, conciliación y aislamiento | `bulk-export-results.json`, `bulk-export-junit.xml`, `bulk-export-html/` |
| Bulk sin fuente habilitada | 1 pasó, cero fallos y cero omitidos | `bulk-preadmission-results.json`, `bulk-preadmission-junit.xml`, `bulk-preadmission-html/` |
| Pricing, consultas y rutas secundarias en Chromium | 4 pasaron, cero fallos y cero omitidos | `frontend-pricing-focus.json`, `frontend-pricing-focus-junit.xml`, `frontend-pricing-focus-html/` |
| API real, intento previo a la última corrección de Combos y a la selección explícita de Pricing | 15 pasaron, 2 fallaron. CSV y XLSX finalizaron con los datos comprobados en los tres dominios | `real-stack-results.json`, `real-stack-junit.xml`, `real-stack-html/` |
| API real, tras corregir Combos y la selección de Pricing | 17 pasaron, cero fallos y cero omitidos. Ocho dominios, dos formatos de Bulk, JWT G7, Gateway y flujo transversal | `real-stack-complete.json`, `real-stack-complete-junit.xml`, `real-stack-complete-html/` |
| API real con el selector de Catálogo corregido | 17 pasaron, cero fallos y cero omitidos | `real-stack-candidate.json`, `real-stack-candidate-junit.xml`, `real-stack-candidate-html/` |
| API real al añadir el traslado y la segunda ubicación | El primer intento terminó 15/17. El segundo comprobó la recepción persistida y terminó 16/17 por la ubicación ausente en la reserva negativa de N01 | `real-stack-transfers.json`, `real-stack-verified.json` |
| API real del candidato con traslado y dos ubicaciones | 17 pasaron, cero fallos y cero omitidos. Se verificó el traslado, cinco unidades en destino y las dos reservas N01 con origen explícito | `real-stack-final-candidate.json`, `real-stack-final-candidate-junit.xml`, `real-stack-final-candidate-html/` |
| Suite general de navegador, primer intento | 663 pasaron, 15 fallaron, 8 omitidas. La ejecución coincidió con compilaciones y laboratorios simultáneos | `frontend-browser.json`, `frontend-browser-junit.xml`, `frontend-browser-html/` |
| Conversión oficial local de Vercel | Rewrites de Gateway/G7, CSP, rutas SPA y assets válidos | `frontend-vercel-assets.log` |
| Unitarias Backend, rerun con OpenSSL | 2 998 pasaron, cero fallos, 107 casos condicionados a instalaciones independientes | `backend-unit-final.json`, `backend-unit-final-junit.xml` |
| Pool Pricing, PostgreSQL descartable | 1 pasó. Saturación de 2 083 ms y 12 lecturas recuperadas en 231 ms, con dos conexiones y cola vacía final | `pricing-pool-rerun.json` |
| Benchmark comercial Pricing | 1 pasó y 2 fallaron. Se registró un timeout de 900 000 ms y un desvío en el ensayo de concurrencia. La repetición enfocada devolvió `PricingPersistenceError` | `pricing-business-performance.json`, `pricing-context-rerun.json` |
| Inventario, PostgreSQL complementario | 59 pasaron, 9 fallaron. Siete casos solicitaron RabbitMQ en el perfil sin broker y dos consultas/pruebas agotaron 5 segundos | `inventory-postgres-rerun.json`, `inventory-postgres-rerun-junit.xml` |
| Pricing y Price Audit, PostgreSQL complementario | 69 pasaron. La preparación de R03/R14/R16/R17 agotó 10 segundos y dejó 4 casos sin ejecutar | `pricing-audit-postgres.json`, `pricing-audit-postgres-junit.xml` |
| Pricing R03/R14/R16/R17, repetición con arranque de 45 segundos | 3 pasaron, cero fallos y cero omitidos | `pricing-r03-rerun.json`, `pricing-r03-rerun-junit.xml` |
| Inventario, alertas, ubicaciones, concurrencia y fixtures de volumen | 16 pasaron. El filtro seleccionó ese subconjunto de la suite de 68 pruebas | `inventory-postgres-focus.json`, `inventory-postgres-focus-junit.xml` |
| Catálogo en Chromium, Gateway y PostgreSQL | 1 pasó, con variantes, edición, recarga, permisos, degradación y dos pestañas | `catalog-browser-complete.json`, `catalog-browser-complete-junit.xml` |
| Suite general de navegador, segunda ejecución | 672 pasaron, 6 fallaron y 8 casos condicionados quedaron omitidos | `frontend-browser-final.json`, `frontend-browser-final-junit.xml`, `frontend-browser-final-html/` |
| Repetición de los seis fallos de navegador | Pasaron los seis, con un worker y caché de Vite independiente. Se conserva el resultado de la suite general | `frontend-browser-recovery.json`, `frontend-browser-recovery-junit.xml`, `frontend-browser-recovery-html/` |
| Benchmark administrativo en Chromium | 81 rutas y 14 familias con foco en navegación. En 100 transiciones de Pricing, p95 de 31,1 ms con respuestas controladas | `admin-browser-performance.json`, `frontend-admin-benchmark-junit.xml` |
| Integración de Taxonomía con PostgreSQL 17 | 69 pasaron. Las dos omisiones corresponden a compatibilidad RabbitMQ H4 y están contabilizadas por el runner | `taxonomy-postgres-rerun.log` |
| Promociones, cupones y G7 sintético con Browser, Gateway y PostgreSQL/TLS | Pasaron el flujo funcional y los 5 escenarios de sesión. Se observaron 6 inicios, 3 renovaciones, 2 cierres y cero reutilizaciones de refresh | `promotions-gateway-certified/gateway-evidence.json`, `session-browser-results.log` |

El ensayo HTTP aislado de Bulk observó, para 500, 5 000 y 10 000 productos, 5/50/100 lecturas de Catálogo y 11/101/201 lecturas de saldos. El p95 por página fue 89,07/51,13/29,43 ms en ese proceso. Las diferencias reflejan el laboratorio y su carga simultánea. Las cifras no proyectan una capacidad de producción.

Las ejecuciones remotas corresponden a la línea base de ambos PR. La CI integral quedó omitida por Draft. Los workflows especializados de Backend finalizaron en esa revisión. [Backend, Bulk navegador](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/actions/runs/46343754326) · [Backend, Bulk–Catalog](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/actions/runs/46343754310) · [Backend, CI](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/actions/runs/46343754298) · [Frontend, CI](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-frontend/actions/runs/46344433520)

Los cambios de Backend están en el commit que incorpora este registro. Los de Frontend están en `b56d6e754764233aabb492ab0932fc4be3635848`. El benchmark comercial de Pricing y la validación integral en GitHub siguen pendientes. Las pruebas de laboratorio se acreditan individualmente. La aceptación de la ampliación pública de Bulk corresponde a G6 y Docs, la política de sesión corresponde a G7 y Seguridad G6, y la constatación de ingreso privado, TLS, PEM y digests requiere autorización del líder G6.
