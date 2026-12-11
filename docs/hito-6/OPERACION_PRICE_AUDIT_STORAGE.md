# Operación de Price Audit Storage — preparación para Axel

Estado: **bucket productivo creado y verificado; configuración privada Azure y certificación operativa pendientes de Axel**. No autoriza despliegues ni nuevas migraciones.

## Configuración de la revisión compatible

| Variable privada de Backend | Valor / criterio |
|---|---|
| AUDIT_STORAGE_URL | URL HTTPS raíz del proyecto Supabase autorizado |
| AUDIT_STORAGE_KEY | Credencial de servicio gestionada como secreto de ACA; nunca VITE, Git o logs |
| AUDIT_STORAGE_BUCKET | `price-audit-exports` (único bucket admitido) |
| AUDIT_EXPORT_FONT | `/app/assets/audit-font/Abel-Regular.ttf`, incluida con OFL.txt en la imagen |
| AUDIT_EXPORT_DIRECTORY | No necesaria para nuevas exportaciones remotas; solo lectura/compatibilidad local si se conserva un volumen antiguo |

No se reutilizan bucket ni credenciales de Bulk por inferencia. El servicio hace peticiones autenticadas Storage REST con timeout de 10s, sin redirecciones y con máximo de 32MiB. La readiness exige bucket con id esperado y public=false. El worker vuelve a comprobar privacidad antes de procesar trabajos.

## Bucket existente: trazabilidad de la migración aplicada

El solicitante aplicó y verificó la migración `20261210224257` (`g6_h6_price_audit_private_exports_bucket_20261210`) en el proyecto `slzglmtiyrzygpkiuthf`. La lectura de `storage.buckets` confirmó la configuración siguiente. El [SQL exacto archivado](evidencias/supabase/20261210224257.aplicada.sql) se copió del historial de migraciones y está fuera de los migradores: **no volver a ejecutarlo**. No se realizaron escrituras productivas durante esta corrección.

```json
{
  "id": "price-audit-exports",
  "name": "price-audit-exports",
  "public": false,
  "file_size_limit": 33554432,
  "allowed_mime_types": ["text/csv", "application/pdf"]
}
```

Revisar políticas existentes de storage.objects y privilegios de servicio. No agregar políticas de acceso anon/authenticated indiscriminadas. El navegador descarga por Gateway con G7 y el mismo propietario del trabajo. No se publican URL firmadas ni públicas.

## Validación operativa

1. Verificar SHA, digest y revisión efectiva antes de cambiar tráfico. Confirmar el entorno apunta al proyecto revisado y el bucket privado existe.
2. Con tester G7 autorizado, exportar CSV y PDF con filtros acotados: 202 → export_id → fila QUEUED/PROCESSING → COMPLETED → objeto privado → descarga Gateway, con correlationId sanitizado.
3. Otro gestor recibe 404 al consultar/descargar el trabajo; sin identidad 401, rol incorrecto 403. Validar acentos y contenido en el PDF.
4. Axel reemplaza controladamente la revisión y vuelve a descargar los mismos bytes. Registrar hash, digest, revisión, tráfico, hora UTC y evidencias.
5. Si no hay almacenamiento/preparación antes del INSERT, devolver 503 `EXPORTACION_NO_ADMITIDA`. Un error posterior o incierto conserva protección de reenvío; no repetir un POST por falta de respuesta.
6. Revisar huérfanos: solo objetos con identidad job.artifact.csv/pdf de más de 15min, en barridos acotados/paginados. Nunca borrar trabajos PROCESSING, referencia vigente o durante fallo de consulta. COMMIT ambiguo conserva artefacto.

## Certificación pendiente y reversión

La reauditoría incorpora Supabase Storage real local descartable, PostgreSQL 17 y pruebas CSV/PDF con ambas credenciales: sb_secret_ y service_role JWT. Las cuatro pruebas pasan privacidad, no sobrescritura, permisos, descarga y reinicio Nest. Ejecutar `node scripts/ci/run-audit-storage-real.mjs` con Docker y Node compatible; crea y detiene únicamente su stack temporal. No usa credenciales ni recursos de producción. El bucket de destino ya existe. Faltan variables privadas ACA, recorrido Gateway/G7 autorizado y prueba de cambio de revisión ACA, a cargo de Axel. No declarar certificación productiva hasta esa evidencia.

Conservar la revisión compatible con Storage al revertir frontend. Si se revierte backend a una imagen anterior, suspender nuevas admisiones y conservar los objetos para recuperación; la imagen anterior no entiende `audit-storage:`. No hay DDL para revertir ni autorización para eliminar el bucket o reescribir jobs. Los estados inciertos anteriores se revisan de forma asistida; nunca se limpian masivamente en sessionStorage.

Referencias verificadas: [Storage privado](https://supabase.com/docs/guides/storage/buckets/fundamentals), [descarga autenticada](https://supabase.com/docs/reference/javascript/storage-from-download), [changelog](https://supabase.com/changelog). Documentación consultada el 2026-12-10; las claves quedan exclusivamente en servidor.

## Credenciales y Gateway obligatorios (P1-01/P0-01)

El adaptador envía todas las claves en `apikey`. Para `sb_secret_` omite Authorization porque no es JWT; para service_role JWT conserva Bearer. No usar clave publishable/anon ni reutilizar secretos de Bulk. Elegir la credencial backend aprobada por el operador y guardarla como secreto ACA. [Documentación de claves Supabase](https://supabase.com/docs/guides/getting-started/api-keys), consultada 2026-12-10.

El release debe incluir **api-gateway**, price-audit-svc y Frontend coordinados: Gateway admite `EXPORTACION_NO_ADMITIDA` exclusivamente en el 503 del provider de crearExportacionAuditoriaPrecios mediante la extensión H6; no se modifica el snapshot congelado H5. El E2E `audit-preadmission.e2e-spec.ts` llega al adaptador real del Frontend. Mantener 503 genérico como incierto.
