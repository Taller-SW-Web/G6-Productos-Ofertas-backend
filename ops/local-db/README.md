# G6 Productos y Ofertas — kit de reconstrucción PostgreSQL 17 local (H5)

**Propósito.** Crear en tu PC una **base `g6_local` completamente nueva** con los 8 esquemas de negocio de G6, sus funciones, triggers, tipos, constraints e índices, y cargar ejemplos ficticios H5. No copia datos del Supabase original ni se conecta a él. La base PostgreSQL se ejecuta en Docker, limitada al loopback.

Este kit **no contiene copias editadas de las migraciones**: el generador toma los `.sql` oficiales de los checkouts de Docs y Backend, los concatena en un SQL ejecutable por `psql` y registra ambos commits y el SHA-256 de cada fuente en el manifiesto. Así no bifurca el historial oficial. Docs se clona desde `master` por defecto; también puedes proporcionar un checkout limpio mediante `-DocsPath` y ambos commits se registran para reproducir esa ejecución.

- 44 archivos SQL fuente, ocho esquemas de negocio, **102 tablas previstas** (incluidas ocho `schema_migrations`).
- PostgreSQL 17, imagen Docker `postgres:17.11`. No usar SQL contra Supabase compartido.

## Uso desde PowerShell 7 (Windows)

Requisitos: Docker Desktop arrancado, Git, Python 3.10+ y PowerShell 7. Git necesita acceder a GitHub al clonar; Docker puede necesitar descargar la imagen la primera vez.

Desde la raíz del checkout Backend:

```powershell
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1
```

Este comando realiza el flujo completo:

1. Usa el checkout Backend actual y clona Docs `master` en `ops/local-db/fuentes/docs` (o acepta `-DocsPath` con un checkout limpio).
2. Genera `salida/g6_esquema_h5_local.sql`, `salida/g6_verificar_h5_local.sql` y `salida/manifiesto_g6_local.json`.
3. Crea el contenedor `g6-pg17-local`, **solo** en `127.0.0.1:54329`, con una base nueva `g6_local`.
4. Ejecuta el esquema, configura ocho logins locales sin acceso de administrador y valida los objetos H5.
5. Carga `sql/seed_demo.sql` y ejecuta `sql/validar_seed_demo.sql` (salvo `-SinSeed`).
6. Guarda los parámetros de conexión exclusivos del PC en `salida/conexion_local_privada.ps1`.

En una base existente, el instalador compara el ledger `g6_local.applied_migrations` con las 44 rutas y checksums del manifiesto recién generado. Una diferencia de ruta, versión o SHA-256 detiene la ejecución antes de aplicar el seed; la validación no modifica la base. Para probar ambos resultados en la base descartable del kit:

```powershell
pwsh -NoProfile -File .\ops\local-db\tests\test_manifest_validation.ps1
```

La prueba confirma primero el manifiesto íntegro, cambia temporalmente un checksum en el contenedor etiquetado del kit, verifica que la validación falle sin alterar el ledger/datos, restaura el checksum y verifica de nuevo.

Para **generar solamente el SQL** (sin Docker, no aplica nada):

```powershell
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1 -SoloGenerar
```

Si ya cuentas con clones limpios en el commit auditado:

```powershell
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1 -DocsPath 'C:\Repos\G6-Productos-Ofertas-docs' -BackendPath 'C:\Repos\G6-Productos-Ofertas-backend' -SoloGenerar
```

Para **destruir y recrear** la base de ensayos (borrará irrevocablemente los datos de ESE contenedor, nunca los de otros):

```powershell
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1 -Recrear
```

El script no hace `docker prune`, no altera otros contenedores y no borra ningún directorio Git. Si falla el SQL, detiene el proceso y deja el contenedor para diagnóstico. Si el contenedor existe, comprueba etiqueta, imagen, enlace a loopback y estado de esquema/seed; no vuelve a aplicar migraciones ni duplica datos. Solo `-Recrear` permite borrar el contenedor si la etiqueta `org.g6.kit=db-local-h5` coincide. No uses `-Recrear` si ya ingresaste datos útiles.

## Conexión backend local

```powershell
. .\salida\conexion_local_privada.ps1
# Cambiar por el usuario del servicio antes de iniciar cada microservicio.
$env:PGUSER = 'catalog_dev_login'
```

Cambia el usuario según el servicio: `catalog_dev_login`, `taxonomy_dev_login`, `pricing_dev_login`, `price_audit_dev_login`, `promotions_dev_login`, `inventory_dev_login`, `combos_dev_login` o `bulk_dev_login`. El `.ps1` generado es privado y está ignorado por `.gitignore`; **no lo subas a Git**. `PGSSLMODE=disable` es exclusivo de este PostgreSQL local sin TLS; no debe emplearse contra Supabase remoto.

**Aviso:** la conectividad real de cada microservicio depende de su propia configuración (`DATABASE_URL`, `PG*`, `G6_DATABASE_SCHEMA`, secretos de autenticación, etc.). Algunos pueden exigir permisos específicos adicionales o readiness de otro sistema; eso se certifica con tests E2E de Backend. El kit crea los esquemas, no habilita automáticamente G7 ni un broker de mensajería.

## Archivos del kit

| Archivo | Uso |
|---|---|
| `sql/00_preparacion_local.sql` | Bloquea otros nombres de BD/otras versiones de PostgreSQL; crea `extensions`, `g6_local.applied_migrations`. |
| `sql/01_roles_locales.sql` | Crea roles de aplicación para las migraciones originales sin entregar propiedad de esquemas al backend. |
| `herramientas/generar_sql_local.py` | Compone y comprueba las migraciones Docs/Backend en orden; genera `g6_esquema_h5_local.sql`. |
| `sql/90_permisos_locales.sql` | Crea usuarios locales y asigna permisos de desarrollo. Incluye el grant duradero de Promotions del 28/11. |
| `sql/99_verificar_esquema.sql` | Comprueba ocho esquemas, 102 tablas, 44 fuentes, triggers H5, destinos R10/Pricing, aislamiento de FKs. |
| `instalar-local.ps1` | Orquesta descarga, generación, Docker, SQL, verificación y credenciales locales. |

## Decisiones de reconciliación

- **Inventory:** para una BD nueva usa `datos/inventory-svc/migrations/0001_inventory_initial.sql`; el archivo original `0001_create_inventory.sql` histórico de Supabase NO se conserva. Es un baseline nuevo que debe validarse funcionalmente.
- **Pricing:** conserva ambos `0003` (índice de inicialización y rutas H5) bajo sus rutas completas; evita colisiones por numeración.
- **Taxonomy:** usa el Backend `0006_service_bus_outbox_delivery.sql` una vez; no aplica el candidato alternativo `h5/0001_outbox_delivery.sql`.
- **Catalog:** aplica 0001–0005 base/H4 y los tres candidatos H5 en una BD nueva. No reaplica sobre Supabase real la tabla ya existente ni el delta global `20261125200417`.
- **Promotions:** crea `h5_coupon_operations`/`h5_coupon_outbox` y el permiso para invocar `fn_begin_inbox` y `fn_valid_envelope` en el login local.
- **Bulk:** conserva el orden de `0004` hasta `0009` y la ampliación de tres destinos H5.
- **Extensiones:** crea `btree_gist` y `pgcrypto` en `extensions` antes de Pricing.
- **Historias de migración:** los scripts de Docs rellenan los ocho registros de migraciones *locales*. Los scripts adicionales se registran en `g6_local.applied_migrations` y **no se fabrican entradas en `supabase_migrations.schema_migrations`**.

## Alcance y limitaciones

1. Replica **solo los ocho esquemas de negocio del backend**, no el servicio completo de Supabase. Las estructuras gestionadas por Supabase (`auth`, `storage`, `realtime`, `vault`) y los buckets/objetos de `catalog-products` y `bulk-private` **no se recrean en Docker PostgreSQL plano**. Si requieres Supabase Storage/Auth local, hay que usar Supabase CLI para levantar la plataforma y adaptar el proceso.
2. No copia datos existentes ni datos comerciales reales. Incluye `sql/seed_demo.sql`, con datos ficticios deterministas que el instalador aplica y valida por defecto; `-SinSeed` permite reconstruir únicamente el esquema.
3. Los permisos en `90_permisos_locales.sql` son de **desarrollo local**; no son un reemplazo de los grants de Supabase. No se configuran `anon`/`authenticated` ni Data API.
4. El criterio de 102 tablas y los checks de columnas/triggers verifican **cobertura estructural básica**, no equivalencia byte a byte de absolutamente todas las columnas, defaults, índices y políticas, ni resultados de todos los flujos HTTP/Service Bus.
5. El kit se certificó en Docker con PostgreSQL `17.11`: instalación limpia, validación del seed y segunda ejecución sin duplicaciones. También se probó que el preflight rechaza la base local `postgres` antes de crear schemas. Esta evidencia cubre el esquema y los datos sintéticos; no acredita E2E HTTP, publicación real a Azure Service Bus ni equivalencia con todos los servicios gestionados de Supabase.

**Prohibido usar los SQL de este paquete sobre el proyecto Supabase remoto `slzglmtiyrzygpkiuthf` o cualquier entorno con datos reales.**

## Seed de demostración H5

El kit incluye `sql/seed_demo.sql`, un conjunto de **datos totalmente ficticios** para pruebas locales. El instalador **aplica el seed automáticamente** después de crear y validar los ocho esquemas; al final ejecuta `sql/validar_seed_demo.sql`. Para generar una base vacía sin datos comerciales, usa `-SinSeed`.

```powershell
# Desde la raíz del checkout Backend, con Docker Desktop, Git, Python 3.10+ y PowerShell 7:
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1

# Crear esquema vacio (sin seed):
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1 -SinSeed

# Si creaste previamente una base vacia con este kit:
pwsh -NoProfile -File .\ops\local-db\aplicar-seed-local.ps1

# Recrear exclusivamente el contenedor con etiqueta del kit, BORRANDO sus datos:
pwsh -NoProfile -File .\ops\local-db\instalar-local.ps1 -Recrear
```

Escenarios: **16 productos** (11 activos, 4 inactivos y 1 borrador), **5 variantes** (2 activas y 3 inactivas), **5 promociones**, **3 combos**, **5 reservas**, **11 operaciones de inventario**, **2 lotes Bulk** con 5 filas y reintentos, **5 registros de auditoria de precios**, cupones consumidos y restaurados, movimientos de kardex y mensajes asíncronos ya procesados. Precios y existencias cubren SKU y canales Marketplace/Chatbot/Retail. Las marcas, clientes, referencias de órdenes e imágenes placeholder son ficticios.

**Seguridad y consistencia:** el seed solo se ejecuta en una base de nombre `g6_local`, exige PostgreSQL 17, los 8 esquemas completos y todas las migraciones del manifiesto. **Rechaza** bases comerciales con datos previos. Se ejecuta en una **única transacción** y verifica constraints/triggers antes del COMMIT. Las filas de outbox/inbox y entregas H5 son historial ficticio terminal para evitar reprocesamiento al arrancar servicios. Los timestamps `sent_at`/`published_at` **no prueban una publicación real en Azure Service Bus**, y el kit no conecta al broker. El recorrido Bulk→Catalog no tiene entrega de ejemplo porque los fixtures no contienen el evento contractual `catalog.bulk.upsert.requested`; tampoco se declara habilitado ese runtime. No reinicies servicios emisores/consumidores contra este dataset hasta comprobar su configuración de mensajería.

Los enlaces `demo://` representan documentos históricos de archivos; **no son ficheros descargables operativos de Supabase Storage**. Las URLs `placehold.co` son imágenes placeholder que dependen de Internet: para una demo offline completa, sustituir por una ruta de archivos o un servidor estático local. El esquema no contiene un módulo de pedidos de G5: `PED-2026-*` son referencias sintéticas de transacciones externas, no registros de pedidos reales.

**Limitación:** la certificación cubre instalación del esquema, constraints y seed en PostgreSQL 17; no equivale a pruebas funcionales de todos los flujos HTTP/Service Bus. La base por sí sola no levanta G7, Supabase Storage/Auth, Azure Service Bus ni los microservicios/frontend. Cada servicio debe configurarse individualmente con la conexión local si su implementación ofrece adaptador PostgreSQL.

### Conexión y servicios gestionados

El kit genera `salida/conexion_local_privada.ps1` (ignorado por Git), con usuario y contraseña aleatorios de desarrollo. Cárgalo en la sesión PowerShell antes de iniciar un servicio:

```powershell
. .\ops\local-db\salida\conexion_local_privada.ps1
$env:PGUSER = 'catalog_dev_login' # ajusta al rol del servicio
```

El archivo exporta `PGHOST=127.0.0.1`, `PGPORT=54329`, `PGDATABASE=g6_local` y `PGSSLMODE=disable`. Las credenciales se generan localmente; no las compartas ni las subas. El kit solo crea PostgreSQL de negocio. Supabase Auth y Storage siguen siendo servicios gestionados y separados; no se recrean usuarios, grants administrados, buckets ni objetos. Las referencias `demo://` e imágenes son ejemplos, no objetos Storage locales.

El instalador toma los commits presentes de ambos checkouts y los registra en el manifiesto generado, junto con el SHA-256 de cada migración. Para reproducir una instalación certificada, usa los mismos SHAs del manifiesto de esa ejecución. No modifica migraciones históricas; los ajustes locales reproducibles se aplican al SQL generado y se anotan en el manifiesto.

La carpeta `fixtures/` incluye CSV ilustrativos de importaciones y exportación para inspección y demos; **no se cargan automáticamente ni simulan objetos Storage**. El historial SQL referencia URIs `demo://` de manera intencional.
