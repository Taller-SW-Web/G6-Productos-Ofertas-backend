# Integración del emulador en el backend G6 (local, opt-in)

## Por qué hace falta un adaptador

En `master` (revisado el 30-11-2026), Catalog, Bulk, Pricing, Price Audit, Inventory, Taxonomy, Promotions y Combos construyen clientes con `ServiceBusClient(namespace, credential, options)` y credenciales administradas. El emulador oficial **solo** acepta el modo de cadena de conexión de desarrollo en localhost. Además, varios servicios validan que el FQDN termine en `.servicebus.windows.net`.

El parche **no desactiva** esas validaciones ni permite URL arbitrarias. Se deja el FQDN sintáctico fijo `g6-local-emulator.servicebus.windows.net` en las configuraciones y se sustituye la creación del SDK por `createG6ServiceBusClient` que, **solo** bajo flag explícito + `NODE_ENV=development`, abre el emulador. En producción se mantiene `ServiceBusClient(namespace, credential, options)`.

### Instalar en un worktree/rama LIMPIOS

```powershell
# Ejemplo desde tu carpeta de trabajo:
git clone https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend.git g6-backend-bus-local
cd .\g6-backend-bus-local
git switch -c trabajo/castilla/bus-local-emulador

# Sustituye la ruta por la carpeta donde extrajiste este ZIP.
$kit = "C:\ruta\g6-servicebus-local"
# Vista previa de archivos afectados, SIN escribir.
node "$kit\backend\instalar-adaptador.mjs" --repo (Get-Location).Path
# Aplicar solo si revisaste la vista previa.
node "$kit\backend\instalar-adaptador.mjs" --repo (Get-Location).Path --aplicar

npm ci
npm run typecheck
npm run lint
# Ejecutar pruebas del backend antes de afirmar que la integración funciona.
```

El instalador **rechaza** el branch `master`/`main`, estados de trabajo con modificaciones y cambios inesperados en el patrón del SDK. Añade una factoría de cliente por microservicio en `src/` porque los `tsconfig.app.json` tienen `rootDir=./src`. Modifica los **11 puntos** de creación real del SDK identificados, nunca las pruebas/unit tests. Usa `git diff` y valida todo antes de mantener el cambio. Para revertirlo, **solo si no tienes otros cambios que conservar**, descarta el worktree de pruebas o revierte selectivamente los archivos con Git.

### Variables por proceso para el transporte local (en una sesión PowerShell)

```powershell
$env:NODE_ENV = "development"
$env:MESSAGING_PROVIDER = "AZURE_SERVICE_BUS"
$env:SERVICE_BUS_NAMESPACE_FQDN = "g6-local-emulator.servicebus.windows.net"
$env:G6_SERVICE_BUS_EMULATOR_ENABLED = "true"
$env:G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING = "Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;"
$env:G6_SERVICE_BUS_PRODUCTION_ENABLED = "false"
$env:G6_SERVICE_BUS_PILOT_ENABLED = "true"
Remove-Item Env:AZURE_CLIENT_ID -ErrorAction SilentlyContinue
Remove-Item Env:G6_ISOLATED_SERVICE_BUS_URL -ErrorAction SilentlyContinue
```

Los flags específicos de Publisher/Receiver de cada microservicio **no se activan automáticamente**; revisa los `service-bus-config.ts` de la versión concreta y las migraciones de Outbox/Inbox. Los siguientes son ejemplos orientativos, sujetos a validación:

| Servicio | Tipo | Referencias de configuración |
|---|---|---|
| Catalog | productores y consumidores | `apps/catalog-svc/src/catalog-messaging.config.ts`, `catalog-service-bus.ts` |
| Pricing | productor/consumidor | `apps/pricing-svc/src/messaging/service-bus-config.ts` |
| Price Audit | consumidor de Pricing | `apps/price-audit-svc/src/messaging/service-bus-config.ts` |
| Inventory | productor/consumidor | `apps/inventory-svc/src/messaging/service-bus-config.ts` |
| Bulk | productor/consumidor | `apps/bulk-svc/src/messaging/bulk-service-bus.ts` |
| Taxonomy | productor/consumidor | `apps/taxonomy-svc/src/config/service-bus.ts` |
| Promotions | consumidor y comandos | `apps/promotions-svc/src/coupons/service-bus-config.ts` |
| Combos | consumidor | `apps/combos-svc/src/messaging/combos-service-bus.ts` |

**Seguridad:** no activar cupones comerciales G5 ni endpoints privados únicamente por tener mensajería local. Promotions exige configuración G7 y otras comprobaciones independientes. El emulador no valida JWT G7, scopes, RBAC ni autorización entre servicios. La ausencia de `AZURE_CLIENT_ID` se aplica **solo** a este modo DEV, no a Azure real.

**NO** definas `G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING` en contenedores Azure, secretos ACA, Vercel o configuración compartida. El adaptador rechaza activarlo en `NODE_ENV=production` o con `G6_SERVICE_BUS_PRODUCTION_ENABLED=true`.

## Pruebas mínimas después del parche

1. `npm run typecheck` y lint/test del backend. Si no pasan, no hagas commit.
2. Ejecuta `./scripts/Probar-G6Bus.ps1 -TodasLasColas` **con consumidores G6 detenidos**. Deben pasar 19/19; no prueba handlers comerciales.
3. Activa un único productor y su consumidor y su base PostgreSQL **descartable** con migraciones actuales.
4. Provoca un evento válido real de la aplicación. Verifica Outbox -> publicación -> recepción -> Inbox/efecto en PostgreSQL, correlación y limpieza del worker.
5. Prueba fallo temporal/reintento y DLQ para uno o dos flujos, sin asumir que el emulador homologa retención 14 días ni RBAC.
6. Repite tests negativos para asegurar que NODE_ENV=production rechaza la cadena del emulador.

### Límites conocidos

- Máximo **10 conexiones AMQP concurrentes por namespace** del emulador: enciende **solo módulos necesarios por flujo**. El adaptador no fusiona clientes productores/consumidores ni elimina el límite.
- Emulador máximo **TTL 1 h**. En Azure G6 el TTL contractual es **P14D**.
- `SQL Server 2022` es requerido por el emulador, **no sustituye PostgreSQL 17** de los microservicios.
- La instalación es un **adaptador candidato**: no se ha compilado ni probado contra un worktree completo en este entorno. La ejecución de test/typecheck en tu repositorio sigue siendo imprescindible.
