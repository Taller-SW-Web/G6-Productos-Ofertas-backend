# Operación de Price Audit Storage — preparación para Axel

Estado: **preparado, no ejecutado**. No autoriza cambios de producción.

## Configuración de la revisión compatible

| Variable privada de Backend | Valor / criterio |
|---|---|
| AUDIT_STORAGE_URL | URL HTTPS raíz del proyecto Supabase autorizado |
| AUDIT_STORAGE_KEY | Credencial de servicio gestionada como secreto de ACA; nunca VITE, Git o logs |
| AUDIT_STORAGE_BUCKET | `price-audit-exports` (único bucket admitido) |
| AUDIT_EXPORT_FONT | `/app/assets/audit-font/Abel-Regular.ttf`, incluida con OFL.txt en la imagen |
| AUDIT_EXPORT_DIRECTORY | No necesaria para nuevas exportaciones remotas; solo lectura/compatibilidad local si se conserva un volumen antiguo |

No se reutilizan bucket ni credenciales de Bulk por inferencia. El servicio hace peticiones autenticadas Storage REST con timeout de 10s, sin redirecciones y con máximo de 32MiB. La readiness exige bucket con id esperado y public=false. El worker vuelve a comprobar privacidad antes de procesar trabajos.

## Bucket (solo tras autorización específica)

El operador prepara, revisa y aplica la siguiente configuración por la API de Storage `POST /storage/v1/bucket` o dashboard. La credencial se obtiene por el mecanismo de secretos existente. No ejecutar desde frontend ni incluir la clave en ejemplos, capturas o salida de consola.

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

Los tests locales usan PostgreSQL 17 en Docker y doble HTTP de Storage. Falta servicio Supabase aislado real y prueba de revisión ACA. No declarar RESUELTO hasta evidencia de tester.

Conservar la revisión compatible con Storage al revertir frontend. Si se revierte backend a una imagen anterior, suspender nuevas admisiones y conservar los objetos para recuperación; la imagen anterior no entiende `audit-storage:`. No hay DDL para revertir ni autorización para eliminar el bucket o reescribir jobs. Los estados inciertos anteriores se revisan de forma asistida; nunca se limpian masivamente en sessionStorage.

Referencias verificadas: [Storage privado](https://supabase.com/docs/guides/storage/buckets/fundamentals), [descarga autenticada](https://supabase.com/docs/reference/javascript/storage-from-download), [changelog](https://supabase.com/changelog). Documentación consultada el 2026-12-10; las claves quedan exclusivamente en servidor.
