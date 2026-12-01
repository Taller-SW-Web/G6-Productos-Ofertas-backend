# G6 · Azure Service Bus Emulator — paquete local H5

**Estado:** Docker y smoke AMQP verificados en local: emulador ready y 19/19 colas PASS el 2026-11-30 (21:35 hora local). La evidencia detallada está en [Docs H6](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/trabajo/vera/documentacion-service-bus-local/hitos/h6/evidencias/integracion-local/service-bus/README.md). No acredita integración funcional de microservicios. No modifica Azure, Supabase ni servicios remotos.

## 1. Qué contiene

- `docker-compose.yml`: **emulador oficial** Microsoft + Azure SQL Edge (solo dependencia interna; no se expone puerto SQL). Puertos AMQP `127.0.0.1:5672` y health `127.0.0.1:5300`; SQL no se expone.
- `config/Config.json`: **19 colas exactas** de G6 H5, sin topics. TTL local `PT1H`, `MaxDeliveryCount=10`, DLQ por vencimiento habilitada, bloqueo de 1 minuto.
- `manifest/`: matriz CSV/JSON productor–cola–consumidor derivada de `ops/azure/service-bus/main.bicep` del backend.
- `scripts/`: inicialización de licencia y contraseña aleatoria, start/stop/recreate/status, comprobación del manifiesto y pruebas AMQP.
- `smoke/`: cliente `@azure/service-bus` **7.10.0** (la versión del backend inspeccionada) que envía/recibe/complete mensajes inofensivos y guarda un reporte JSON.
- `backend/`: parche opt-in sobre **un worktree limpio y NO principal** de G6 para permitir la cadena del emulador solo en `NODE_ENV=development`; incorpora referencia TypeScript y guía de banderas por servicio.

## 2. Requisitos

- Windows 10/11 con **Docker Desktop + WSL2** y Docker Linux operativo.
- Al menos **2 GB RAM y 5 GB de disco libres** para el emulador según Microsoft. Conviene asignar más RAM considerando el backend y PostgreSQL; el runtime SQL actual es provisional Azure SQL Edge.
- **PowerShell 5.1+** y **Node.js 20+** con npm para ejecutar las pruebas AMQP.
- Internet en el primer `docker compose up` (descarga de imágenes oficiales) y el primer `npm install` del cliente de prueba.
- Aceptar personalmente las licencias del emulador y del motor SQL local. Este paquete **no acepta licencias por ti**.

## 3. Uso rápido (PowerShell, en la carpeta extraída)

```powershell
# Primera instalación: primero leer y aceptar ambas licencias.
.\scripts\Inicializar-G6Bus.ps1

# Validar que están las 19 colas exactas.
.\scripts\Validar-G6Bus.ps1

# Iniciar dos contenedores locales y comprobar HTTP /health = 200.
.\scripts\Iniciar-G6Bus.ps1

# Probar una cola piloto con el SDK REAL de Azure, guardando resultados/*.json.
.\scripts\Probar-G6Bus.ps1

# Solo cuando NO haya consumidores G6 conectados al emulador:
.\scripts\Probar-G6Bus.ps1 -TodasLasColas

# Revisar estado y apagar sin afectar Azure.
.\scripts\Estado-G6Bus.ps1
.\scripts\Detener-G6Bus.ps1
```

Si PowerShell bloquea archivos descargados de internet, ejecuta `Get-ChildItem .\scripts\*.ps1 | Unblock-File` **solo después de inspeccionarlos**. No necesitas desactivar globalmente la política de ejecución. Usa el terminal desde la carpeta raíz del ZIP extraído, donde está `docker-compose.yml`.

> **IMPORTANTE:** el emulador no persiste mensajes tras detener/reiniciar contenedores. No uses pruebas de limpieza o reinicio para datos que deban conservarse.

## 4. Conectar los microservicios G6 al emulador

**No funciona con solo cambiar `SERVICE_BUS_NAMESPACE_FQDN` a `localhost`.** El backend G6 usa `new ServiceBusClient(namespace, ManagedIdentityCredential, ...)` y validaciones del namespace. La cadena del emulador se maneja de otro modo.

En `backend/INTEGRACION_BACKEND.md` hay instrucciones y un parche **opcional** que agrega una factoría protegida para los **11 puntos** de creación del SDK identificados en los ocho servicios. **No altera el modo Azure:** en ausencia del flag local mantiene el constructor original y la identidad administrada. El parche se aplica *solo* con acción explícita, en una rama de trabajo limpia y no principal. No crea commits, PRs ni despliegues.

**Limitación importante:** el emulador soporta **10 conexiones concurrentes al namespace**. El backend tiene distintos clientes emisores/receptores, de modo que **NO se asegura que los 8 microservicios juntos quepan**. Prueba primero parejas/grupos pequeños (por ejemplo Catalog + Pricing, Catalog + Inventory) y revisa la cantidad de conexiones. Para certificar toda la topología bajo producción usa Azure Service Bus real, con RBAC.

## 5. Qué SÍ y qué NO certifica

| Capacidad | Local oficial | Observación |
|---|---|---|
| 19 colas / envío / recepción / complete | Sí | Se comprueba con `Probar-G6Bus.ps1 -TodasLasColas` |
| SDK Node.js + AMQP TCP 5672 | Sí | Sin usar credenciales Azure |
| Entrega peek-lock, abandono y DLQ | Compatible; requiere escenarios específicos | El smoke comprueba solo `complete` |
| TTL real de G6 14 días | **NO** | Emulador máximo 1 hora |
| Azure Managed Identity / RBAC | **NO** | El emulador usa cadena de desarrollo |
| Escenario de 8 servicios a la vez | **NO garantizado** | Solo 10 conexiones concurrentes |
| Persistencia de mensajes al reiniciar | **NO** | Se pierden mensajes/entidades y se recrea la configuración |
| Performance cloud, 14 días, permisos por cola | **NO** | Requiere Azure real |

**No es un sustituto de la certificación H5 en Azure**, pero sí del broker para pruebas locales aisladas. Tampoco instala PostgreSQL ni ejecuta migraciones: este ZIP trata exclusivamente la **mensajería**.

## 6. Solución de problemas

- `./scripts/Iniciar-G6Bus.ps1` falla: verifica Docker Desktop (modo contenedores Linux y WSL2), espacio y RAM; ejecuta `docker compose --env-file .env logs --tail 100` desde la raíz.
- Puerto ocupado: `Get-NetTCPConnection -LocalPort 5672,5300 -State Listen` y cierra el servicio que lo use. Intencionadamente **no** exponemos puertos distintos a localhost.
- `SQL dependency not ready`: espera a que `Azure SQL Edge` termine de iniciar; verifica `docker compose --env-file .env logs mssql`.
- SDK no obtiene mensaje: detén otros consumidores de la misma cola; la prueba es de receptor exclusivo.
- Fallo de configuración al iniciar microservicio: verifica `NODE_ENV=development`, que el *adaptador* esté aplicado, que `SERVICE_BUS_NAMESPACE_FQDN` conserve el namespace ficticio aceptado sintácticamente y que `G6_ISOLATED_SERVICE_BUS_URL` no exista.
- Comportamiento inesperado tras cambios en `config/Config.json`: recrea el emulador conscientemente con `./scripts/Recrear-G6Bus.ps1 -ConfirmarBorrado` (pierde mensajes locales).

## 7. Fuentes y licencias

- [Microsoft Learn: instalación del emulador](https://learn.microsoft.com/en-us/azure/service-bus-messaging/test-locally-with-service-bus-emulator)
- [Microsoft Learn: capacidades y límites](https://learn.microsoft.com/en-us/azure/service-bus-messaging/overview-emulator)
- [Repositorio oficial del instalador y condiciones](https://github.com/Azure/azure-service-bus-emulator-installer)
- [G6: topología H5 Bicep](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/blob/master/ops/azure/service-bus/main.bicep)

**Ningún archivo incluye credenciales reales, acceso a Azure ni datos de Supabase.** La contraseña SQL se genera solo al ejecutar el inicializador; `.env` queda excluido de Git.

## Referencia del backend G6

La configuración contiene las 19 colas de H5: la cola piloto g6.price-audit.from.pricing y las 18 entradas 	opologyQueues de ops/azure/service-bus/main.bicep. El manifiesto identifica este origen. El TTL local máximo es una hora (PT1H); Azure usa 14 días (P14D). Los mensajes expirados van a DLQ y MaxDeliveryCount es 10.

Este paquete instala solo el emulador y herramientas locales. El adaptador incluido es candidato y no se aplica aquí. La integración de runtimes debe revisarse en un PR separado servicio por servicio, sin alterar Outbox, Inbox, reintentos ni deduplicación.


## Decisión temporal de motor SQL

Se probó de nuevo mcr.microsoft.com/mssql/server:2022-latest (linux/amd64) con Docker Engine 29.9.3. SQL Server salió con código 1 y el log exacto Can't find package [system]; searched in the following locations: /opt/mssql/bin /opt/mssql/bin/../lib /, por lo que el emulador no obtuvo conexión SQL ni readiness. Docker tenía 16 CPU y unos 3.64 GiB asignados; el contenedor SQL Server tuvo 0. No se observó presión de memoria como causa. El digest disponible fue sha256:4525e3efac9f3e241cb003bb2ff2a82818b502f37e12049d788b1a9fa7e13b7f. No se identificó una imagen SQL Server vigente/soportada alternativa compatible que pudiera comprobarse en esta ejecución.

Se conserva temporalmente mcr.microsoft.com/azure-sql-edge:latest (digest sha256:902628a8be89e35dfb7895ca31d602974c7bafde4d583a0d0873844feb1c42cf), solo en red Compose interna y sin puerto publicado. Con esta imagen, el health devolvió HTTP 200 y el smoke SDK real pasó 19/19. Esto es compatibilidad observada, **no una declaración de soporte oficial del emulador**. Azure SQL Edge está retirado/depreciado por Microsoft; debe reemplazarse cuando haya una dependencia SQL vigente compatible y validada. La deuda técnica impide considerar este motor una solución permanente.
