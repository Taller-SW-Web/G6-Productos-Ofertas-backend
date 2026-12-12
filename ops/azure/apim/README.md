# Preparación APIM H5 (sin aprovisionamiento)

La plantilla actual usa por defecto `candidateApiName=g6-h5-candidate` y
`candidateApiPath=h5-candidate/api/v1`. El preflight exige ambos parámetros
explícitos en el documento de despliegue y rechaza la ruta operativa `api/v1`.
El Gateway de Azure continúa público: el gate de red `directRoutesBlocked`
del validador no puede pasar en este entorno sin un cutover posterior autorizado.
No aplicar la plantilla ni interpretar un `what-if` vacío como APIM operativo.

Este paquete prepara la importación, el manifiesto de seguridad enriquecido, perfiles de protección parametrizados y las políticas de Azure API Management (`Developer` clásico para laboratorio o reutilización de instancia compatible mediante `reuseExistingApim`). No crea ni muta recursos Azure: el despliegue requiere aprobación operativa y parámetros de red, identidad, observabilidad y cuotas acreditados.

## Inventario de recuperación H6

Usar el registro del commit que sirve el Gateway. El archivo del proxy identifica
los registros base y G5. En la vista previa coordinada de H6 también incorpora
los registros adicionales que ese proxy enruta.

```powershell
python ops/azure/apim/filter-openapi.py `
  --gateway-proxy "$gatewayCheckout/apps/api-gateway/src/routing/gateway-proxy.ts" `
  --openapi "$docsCheckout/contratos/http/openapi.yaml" `
  --gateway-sha $gatewaySha --docs-sha $docsSha --enable-g5 `
  --output "$artifactDir/gateway-openapi.json" `
  --manifest "$artifactDir/operation-security.json"
```

Usar la bandera G5 observada. El inventario conserva el estado del opt-in sin
atribuir grants. En publicación efectiva, la autorización G5 sigue siendo
independiente y el modo de paridad exige todas las operaciones habilitadas.
El manifiesto registra clientes, scopes, audiencia, tipo de contenido de entrada,
introspección y discrepancias por operación, incluidas las decisiones de
Pricing y las anotaciones de G7 que requieren contraste. Mantener el resultado H6 separado de
los artefactos históricos H5 que usa la validación existente.

## Promoción oficial H6

El comando de publicación usa la instancia Developer de Chile Central existente y
el ID <code>g6-productos-ofertas</code>. La revisión de homologación se crea con
restricción a las IPs aprobadas antes de importar operaciones. El Gateway directo
conserva su configuración de ingress durante el procedimiento.

1. Generar los artefactos desde los SHAs aprobados con <code>--gateway-proxy</code>
   y <code>--effective-publish</code>. Seleccionar proveedores y G5 según el
   entorno observado y autorizado. Usar los tres nombres
   <code>gateway-filtered.json</code>, <code>gateway-filtered.compact.json</code> y
   <code>operation-security.json</code> en el directorio de artefactos.
2. En el JSON local de parámetros, indicar <code>deploymentStage=effective</code>,
   <code>environmentTier=production</code>, <code>reuseExistingApim=true</code>,
   <code>releaseRevision</code> mayor a 1, <code>releaseTestIps</code> IPv4
   aprobadas, <code>expectedGatewayRevision</code>, <code>expectedGatewayDigest</code>,
   referencias de aprobación, CORS y los hashes del manifiesto. Registrar
   <code>g7RegistrationAnnotationsReviewed</code> después de contrastar evidencia.
   Mantener la cadena de Application Insights en un archivo local protegido.
   La identidad administrada de APIM necesita Monitoring Metrics Publisher
   en el recurso aprobado. Check verifica la asignación mediante lectura.
3. Llamar <code>scripts/Desplegar-APIM.ps1 -OfficialAction Check</code> con
   <code>-SubscriptionId</code>, <code>-ParametersFile</code>,
   <code>-ArtifactsDirectory</code>, <code>-ExpectedGatewaySha</code>,
   <code>-ExpectedDocsSha</code> y <code>-ReleaseStateFile</code>.
4. Ejecutar el mismo comando con <code>-OfficialAction Stage</code> y certificar
   la revisión mediante la URL de revisión protegida. El estado local guarda la
   revisión anterior y la política de acceso restringido. Si ARM termina el
   despliegue y se interrumpe la verificación local, usar
   <code>-OfficialAction VerifyStage</code> para revalidar Azure y actualizar el
   estado de la revisión protegida sin importar de nuevo el catálogo.
5. Ejecutar <code>node ops/azure/apim/tests/certificar-revision.mjs
   manifest.json plan-local.json recibo.json</code> con casos aprobados y
   credenciales de servidor en variables referenciadas por nombre. Cada caso
   indica operación, path materializado, identidad, respuesta esperada y datos
   de homologación cuando corresponda. El ejecutor registra las correlaciones
   de la revisión sin persistir credenciales.
   Cada observación registra identificador de traza y correlación, hora,
   operación, estado y método. El plan usa los casos <code>operation</code>,
   <code>jwtMissing</code>, <code>jwtInvalid</code>, <code>jwtExpired</code>,
   <code>role</code>, <code>scope</code>, <code>audience</code>, <code>client</code>,
   <code>rateBurst</code>, <code>quota</code>, <code>cors</code> e <code>internal</code>.
   Los casos de mutación siguen exigiendo datos de homologación y una referencia
   de autorización. Las credenciales permanecen en variables privadas de servidor.
   Ejecutar <code>-OfficialAction RehearseRollback</code> para verificar las
   transiciones ARM en una API aislada y vacía de la misma instancia.
   Con <code>-TestReceipt</code>, <code>-OfficialAction Promote</code> comprueba
   el inventario, la huella de las políticas y el resultado del ensayo de
   reversión. Obtiene directamente las solicitudes, dependencias del Gateway
   y decisiones de JWT desde el workspace Azure y exige la cobertura completa.
6. Usar <code>-OfficialAction Rollback</code> con el mismo
   <code>-ReleaseStateFile</code> para restaurar la revisión previa. El comando
   vuelve a restringir primero la revisión retirada y preserva el APIM.

La decisión H6 admite <code>releaseAcceptance=H6_TECHNICAL</code> con
<code>humanFunctionalResult=NO_EJECUTADO_POR_DECISION_DEL_RESPONSABLE</code>.
En ese modo el promotor exige dos rechazos en Azure por cada operación, para
JWT inexistente e inválido, y la ejecución local de la misma expresión JWT
que se obtuvo de las políticas de Azure, con identidades sintéticas. También
verifica CORS, las exclusiones, el ensayo de rollback y la conectividad APIM
→ Gateway usando un GET de <code>/health</code> en la API aislada y protegida.
<code>gateway-connectivity.json</code> identifica la traza corroborada por
Azure Monitor. Los resultados funcionales humanos y técnicos se informan por
separado. Los grants y controles de la API conservan el contrato operativo.

## Contrato filtrado y manifiesto enriquecido (`APIM-C01`, `APIM-C03`)

`filter-openapi.py` separa explícitamente:
1. `contractInventory` (154 operaciones de OpenAPI `0.7.0-rc.3`).
2. `gatewayStaticRegistry` (registro base y overlay G5).
3. `candidateCatalog` (`operations` candidatos APIM).
4. `effectivePublication` (importación efectiva **fail-closed**: `environmentEnabled=false` por defecto hasta recibir `--enabled-providers`, `--security-profile`, allowlist pública autorizada y resolución de allowlists M2M).

El catálogo de release de Chile contiene 149 operaciones, incluidas las cuatro G5 autorizadas. Se conservan fuera las cinco operaciones `x-internal` y las dos consultas administrativas de Pricing. El catálogo es un candidato versionado. La publicación efectiva conserva los controles de identidad, procedencia y anti-bypass.

El uso de `--enable-g5` por sí solo no autoriza publicación operativa: requiere además `--g5-authorized` explícito. Para operaciones M2M, la falta de `x-service-audience` o `x-required-scope` bloquea el catálogo; la falta de `x-allowed-client-ids` (ej. `consultarDisponibilidadCombo`) se registra como `clientAllowlistStatus: "PENDING_G7_ALLOWLIST"` sin inventar clientes y bloquea `effectivePublication` (`--effective-publish`). Operaciones con seguridad alternativa (`obtenerCombo`, `consultarDisponibilidadCombo`) conservan ambas modalidades en `securityAlternatives` (`identityType: "human_or_m2m"`).

Cada entrada de `operations` incluye:
- `operationId`, `apimOperationId`, `method`, `path`, `secured`
- `authSchemes`, `identityType` (`public`, `human`, `m2m`), `issuerRequired`, `audienceRequired`, `audience`
- `scopes`, `roles`, `allowedClients`, `introspectionRequired`
- `exposureProfile`, `rateProfile`, `environmentEnabled`, `g5OptIn`

```powershell
python ops/azure/apim/filter-openapi.py `
  --openapi ..\docs\contratos\http\openapi.yaml `
  --gateway-routes apps/api-gateway/src/routing/contract-routes.ts `
  --g5-routes apps/api-gateway/src/routing/g5-h5-routes.ts `
  --docs-sha 5f30802129ba4bbc0674dcc5878f10065f443118 --gateway-sha 097dac1bf4a8dcf5c6e799742d2df340f6d893d5 `
  --enable-g5 --g5-authorized `
  --output ops/azure/apim/openapi/gateway-filtered.json `
  --compact-output ops/azure/apim/openapi/gateway-filtered.compact.json `
  --manifest ops/azure/apim/openapi/operation-security.json
```

### Publicación G5 en Chile

| Método y ruta | Operación | Scope de `modulo-ventas` |
|---|---|---|
| POST /cupones/consumos | `admitirConsumoCuponH5` | `cupones:consumir` |
| POST /cupones/restauraciones | `admitirRestauracionCuponH5` | `cupones:restaurar` |
| GET /cupones/operaciones/{operationId} | `obtenerOperacionCuponH5` | `cupones:operaciones:leer` |
| GET /inventario/reservas/{reservaId}/estado | `obtenerEstadoReservaH5` | `inventario:reservas:estado:leer` |

1. En el release aprobado, comprobar que Gateway sirve el digest previsto con `GATEWAY_G5_H5_ENABLED=true` y que Promotions e Inventory están sanos. Usar el perfil `standard` y mantener Modalidad B.
2. Registrar el inventario y las políticas de la API activa como respaldo. Preparar el cambio en una revisión protegida, con acceso de prueba limitado hasta instalar y comprobar las cuatro políticas M2M. Conservar las operaciones, políticas y CORS vigentes.
3. Verificar el delta exacto, el origen de Gateway, el rechazo por falta de JWT y el rechazo a una identidad sin el cliente o scope requerido. Confirmar que las cinco rutas privadas y las dos consultas Pricing permanecen fuera. Publicar la revisión tras estas comprobaciones y conservar la revisión previa para recuperar tráfico.
4. Registrar las pruebas positivas con evidencia G5 usando `modulo-ventas`. La sesión humana disponible en G6 permite probar denegaciones, con resultados separados de la aceptación funcional.

## Orden de políticas, perfiles y correlación (`APIM-C02`, `APIM-C04`, `APIM-C05`)

1. **Correlación (`api.xml`):** valida `X-Correlation-Id` como UUID (genera uno nuevo si falta; rechaza con `400 VALIDACION` si es inválido o duplicado) y lo propaga en solicitud, respuesta exitosa, rechazos 401/403/429 y `<on-error>`.
2. **CORS (`api.xml`):** orígenes explícitos sin wildcard, `allow-credentials="false"`, exponiendo `Content-Disposition`, `Location`, `Retry-After` y `X-Correlation-Id`.
3. **Identidad (`operation-secured.xml`):** `validate-jwt` contra `g7-openid-config-url` y `g7-issuer`. Solo las operaciones M2M (o con `audienceRequired=true`) exigen audiencia técnica (`g7-audience`), sin imponerla a tokens humanos cuando el contrato G7 no la establece. Rechazos sin identidad válida devuelven `401 TOKEN_INVALIDO`.
4. **Autorización en borde (`operation-secured.xml`):** valida `tipo` (`acceso` vs `servicio`), rol, scope y allowlist de clientes declarados por el contrato, devolviendo `403 SCOPE_INSUFICIENTE`. Gateway y provider mantienen sus propias barreras e introspección.
5. **Clave de tasa confiable:** `sub` del JWT ya validado para rutas protegidas; `context.Request.IpAddress` para lecturas públicas (nunca `X-Forwarded-For` ni `X-Real-IP`).
6. **Perfiles de protección (`main.bicep`):** parámetros separados para `commercial_read`, `admin_read`, `business_write`, `multipart_import`, `expensive_export` y `g5_protected`, cubriendo ráfaga (`rate-limit-by-key`), cuota por ventana (`quota-by-key`) y concurrencia (`limit-concurrency` en operaciones costosas/multipart/G5). Los valores por defecto son fixtures de laboratorio, no límites productivos aprobados.
7. **Transporte y diagnóstico:** `<forward-request buffer-request-body="false" />` preserva streaming multipart y descargas; `apiDiagnostics` registra únicamente `x-correlation-id` con `body.bytes = 0`, sin tokens ni cuerpos en Application Insights.

## Infraestructura, red privada y anti-bypass (`APIM-C06`)

- `main.bicep` permite aprovisionar el candidato `Developer` clásico de laboratorio (`reuseExistingApim = false`) o reutilizar una instancia compatible existente (`reuseExistingApim = true`).
- La comunicación APIM → Gateway admite dos modalidades válidas en ACA (`validate-parameters.py` / `apim-live-acceptance.mjs`):
  - **Modalidad A (Gateway interno):** `external = false`, `vnetConfiguration != null`, DNS privado y conectividad privada verificada.
  - **Modalidad B (Gateway externo con allowlist):** `external = true`, reglas `ipSecurityRestrictions` exclusivamente `Allow` (sin mezclar `Allow`/`Deny` ni usar `0.0.0.0/0`), restringidas a `expectedApimOriginCidrs` y con bloqueo real desde orígenes no autorizados.
- Los ocho microservicios permanecen sin ingress público (`external: false`).
- Rollback reversible mediante exportación previa de revisión, `operationSetSha256` y hashes SHA256 calculados sobre el XML real de políticas obtenido vía `az apim` / `az rest --method get`.
- Las pruebas k6 (`apim-rl-k6.js`) exigen explícitamente un manifiesto efectivo autorizado (`APIM_EFFECTIVE_MANIFEST_PATH` con `publicationMode="effective"` y `effectivePublication.authorized=true`, nunca el catálogo candidate).

## Plan de aceptación APIM-T01–T08 / RL-01–RL-06

| Caso | Criterio canónico | Estado |
|---|---|---|
| APIM-T01 | HTTPS hacia operación autorizada y owner esperado | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T02 | JWT válido e inválido (`401`, sin exposición de token) | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T03 | Scope y cliente incorrectos (`403`, sin llamada upstream) | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T04 | CORS (orígenes explícitos, `Content-Disposition`, `Location`, sin wildcard) | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T05 | Antiabuso integral, burst `429`, cuota, aislamiento, concurrencia y anti-bypass | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T06 | Ruta desconocida o las 5 privadas `404` sin llegar al provider | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T07 | Correlación `X-Correlation-Id` UUID preservada/generada en todo flujo | Estático preparado; instancia `BLOCKED_INFRA` |
| APIM-T08 | Comparación privada y rollback de revisión/políticas | Estático preparado; instancia `BLOCKED_INFRA` |
| RL-01..RL-06 | Perfiles burst, cuota, concurrencia, aislamiento y anti-bypass según Docs | Harness L1 local implementado para burst/recuperación, cuota y concurrencia; Azure sigue `STANDBY` y RL-05/06 requieren evidencia externa adicional |

## Demo 4 — rate limiting y recuperación APIM

El runner independiente es `scripts/h5/k6/bin/ejecutar-rate-limit.ps1`. Usa k6 y su dashboard nativo; no levanta Grafana ni dashboard propio. Los perfiles disponibles son `demo-rate-limit` (RL-01..03), `aislamiento` (RL-04), `cuota` (extensión) y `concurrencia` (observación RL-06, inconclusa sin idempotencia). El perfil principal solo prueba un GET efectivo, una identidad, el límite burst y la recuperación; no requiere export de Price Audit, cuatro tokens ni cuota.

En modo `remote`, el preflight comprueba el host HTTPS, la operación y método exactos del manifiesto efectivo, los parámetros y la revisión desplegada, los SHA del manifiesto/OpenAPI/política, el perfil de tasa, presupuesto de solicitudes, RPS, VUs, concurrencia, duración y ventana. También valida el permiso firmado por Infra y G7 contra la identidad y el hash del token inyectado en `APIM_RL_TEST_TOKEN`; para `aislamiento` valida además el segundo consumidor y token. `APIM_RL_AUTHORIZED=1` no autoriza tráfico. Los máximos del permiso deben derivarse de la operación y del despliegue efectivo; no uses números de laboratorio para aumentar la carga.

Configura el directorio privado `$PermitDir` fuera de Git con el JSON equivalente a [`tests/rate-limit-run.example.json`](tests/rate-limit-run.example.json), el manifiesto efectivo, parámetros efectivos, XML de política exportado y permiso vigente. El token se suministra solo mediante el entorno del proceso, no en argumentos ni archivos. Ejecuta primero el preflight sin tráfico y luego la medición:

~~~powershell
$K6 = (Get-Command k6 -CommandType Application).Source
$PermitDir = (Resolve-Path 'ops/azure/apim/.local/rate-limit').Path
$Run = @{
    Profile = 'demo-rate-limit'
    Mode = 'remote'
    Config = Join-Path $PermitDir 'config.json'
    Manifest = Join-Path $PermitDir 'manifest.effective.json'
    Parameters = Join-Path $PermitDir 'parameters.effective.json'
    Policy = Join-Path $PermitDir 'policy.effective.xml'
    Permit = Join-Path $PermitDir 'permit-infra-g7.json'
    K6Path = $K6
}

.\scripts\h5\k6\bin\ejecutar-rate-limit.ps1 @Run -SoloValidar
.\scripts\h5\k6\bin\ejecutar-rate-limit.ps1 @Run -Dashboard
~~~

El permiso de staging y la ventana aprobada son obligatorios. Para laboratorio local, usa `-Mode local` solo con host loopback y un manifiesto marcado `LOCAL_SIMULATION`; los resultados se etiquetan `L1_LOCAL_POLICY_SIMULATION` y no certifican Azure.

### Guion de 2–3 minutos

Antes de la ventana, deja abiertas estas vistas, sin editar ni guardar políticas:

1. **Azure Portal → API Management services → `apim-g6-productos-chile` → APIs → APIs → API activa → operación GET exacta del permiso → Inbound processing → Calculate effective policy.** Enseña el `rate-limit-by-key` efectivo, `calls`, `renewal-period`, clave por consumidor y revisión/hash que coinciden con el pack firmado. Microsoft recomienda revisar Calculate effective policy porque la limitación puede heredarse de distintos scopes ([referencia de throttling](https://learn.microsoft.com/en-us/troubleshoot/azure/api-mgmt/availability/request-throttling-http-403)).
2. **Azure Portal → API Management services → `apim-g6-productos-chile` → Monitoring → Application Insights** y, en otra pestaña, **Container Apps → `api-gateway` → Logs**. No cambies logging ni muestreo para la demo.
3. En PowerShell, ejecuta `-SoloValidar`, confirma el permiso/identidad y ejecuta `-Dashboard`. El dashboard nativo aparece en `http://127.0.0.1:5665` mientras corre k6.
4. En k6 observa VUs, solicitudes/s, latencias, offered/admitted/rejected y códigos HTTP. La fase normal devuelve 200; la ráfaga supera el límite firmado, muestra 429 y `Retry-After`; el runner detiene solicitudes, espera el valor observado y prueba el mismo token/operación para obtener 200.
5. En el resumen JSON/console verifica el 429, el `Retry-After`, el tiempo de espera y el 200 de recuperación. Para RL-05, busca los IDs de correlación rechazados en APIM y confirma que no haya request/dependency correspondiente en Gateway; los IDs admitidos sí deben correlacionarse. La telemetría no muestreada o sin correlación deja RL-05 en `INCONCLUSIVE`. Application Insights registra requests de entrada y dependencias `forward-request` cuando existen; revisa la transacción de extremo a extremo ([guía de Application Insights](https://learn.microsoft.com/en-us/azure/api-management/api-management-howto-app-insights)).
6. Abre `scripts/h5/k6/.local/apim-rate-limit/<run-id>/dashboard.html` como respaldo junto a `summary.json`, `k6-summary.json` y `evidence-index.json`. `FAIL` indica que el comportamiento esperado no se acreditó; `INCONCLUSIVE` indica falta de HTML o evidencia externa; `NOT_RUN` corresponde al preflight. Un `PASS` de ejecución local solo demuestra el harness simulado, y RL-06 permanece inconcluso sin probar idempotencia.

Si `Retry-After` excede el tiempo disponible, deja terminar la recuperación después de la ventana aprobada: no reduzcas renewal-period ni alteres la política para la exposición. La suite de pruebas locales incluye casos positivos y negativos y corre únicamente contra loopback.

## Mecanismo de dos etapas (`deploymentStage`) y scripts operativos

Para resolver la dependencia circular entre `directRoutesBlocked: true` y la IP pública asignada por APIM tras su creación, `main.bicep` y `validate-parameters.py` soportan `deploymentStage`:
- `infrastructure` (Etapa A): aprovisiona únicamente la instancia base APIM Developer (`External` VNet en `snet-g6-apim`) y el logger de Application Insights, **sin publicar APIs de negocio**.
- `effective` (Etapa B, valor por defecto): exige manifiesto `effective`, `effectivePublication.authorized=true`, `expectedApimOriginCidrs` y `directRoutesBlocked=true` (Modalidad A o Modalidad B en `api-gateway`).

Scripts de operación bajo demanda en `ops/azure/apim/scripts/`:
- `Iniciar-G6.ps1`: restaura `minReplicas=1, maxReplicas=1` en las 9 Container Apps y valida readiness.
- `Detener-G6.ps1`: verifica jobs activos y mensajes pendientes en Service Bus (sin purgar colas) antes de escalar a 0 réplicas.
- `Desplegar-APIM.ps1`: valida parámetros y despliega/recrea APIM mediante Bicep (`infrastructure` o `effective`), verificando soft-delete y asignando `Monitoring Metrics Publisher`.
- `Conectar-APIM.ps1`: lee las IPs públicas de `apim-g6-productos-chile`, asegura `serviceUrl` en `g6-productos-ofertas` sin duplicar `/api/v1`, actualiza `ipSecurityRestrictions` Allow-only (Modalidad B) sin ventana de exposición (agrega reglas nuevas antes de quitar obsoletas), valida explícitamente HTTP `403` directo y ejecuta rollback automático ante fallo.
- `Eliminar-APIM.ps1`: elimina exclusivamente `apim-g6-productos-chile` previa autorización explícita (`-AuthorizeDelete`), preservando VNet, `snet-g6-apim`, `nsg-g6-apim`, Application Insights y ACA.
- `Verificar-G6.ps1`: auditoría de red, APIM, Modalidad B, réplicas ACA y pruebas HTTP reales (`403` directo, `401`, `400`, `404`, CORS preflight y soporte opcional `-JwtToken` para `200`).
- `export-apim-openapi.py`: normaliza determinísticamente OpenAPI 3.1.0 filtrado a OpenAPI 3.0.3 compatible con el importador de Azure APIM.

> **Nota de Soft-Delete e IP pública:** al eliminar APIM, Azure retiene el nombre durante 48 horas en soft-delete (requiere `az apim deletedservice purge` si se recrea antes con el mismo nombre). Al usar la IP administrada por APIM, una recreación puede asignar una IP diferente, por lo que debe ejecutarse `Conectar-APIM.ps1` tras recrear.
