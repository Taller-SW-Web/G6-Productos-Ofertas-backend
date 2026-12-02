# Trazabilidad de Infraestructura, Seguridad Temporal y Cobertura Secundaria (H6)

## 1. Infraestructura de ingreso: APIM histórico vs Gateway HTTPS directo

- Los jobs estáticos de CI denominados `apim-candidate` (validación de OpenAPI filtrado y manifiesto de operaciones) conservan su nombre técnico histórico para validar reglas del contrato filtrado, pero **no demuestran un APIM vivo en Azure**.
- Conforme al estado vigente desde el `29/11/2026` (retiro temporal de APIM Chile), la arquitectura activa utiliza **Gateway HTTPS directo** entre Frontend y los microservicios G6. Los hallazgos originales de Vercel del `28/11` referidos a CORS contra el APIM retirado son históricos de esa infraestructura anterior.

## 2. Excepción temporal de sesión (`sessionStorage`), XSS y plan de retiro

- Frontend #111 aplica la excepción temporal **G7 SPEC-06 H-11**: `sessionStorage` por pestaña guarda únicamente `refreshToken` e identidad esperada para evitar pérdida de sesión al recargar mientras no exista BFF/`HttpOnly`. El `access JWT`, los roles, OTP y contraseñas no se persisten en almacenamiento del navegador, y cada recarga vuelve a validar identidad/roles contra G7.
- Se verificaron Web Locks, marcadores por pestaña, no-replay de `POST` inciertos en `503`/`429`, retención controlada ante `401/403` y limpieza en `logout` entre identidades en pruebas locales/CI.
- **Límite y riesgo XSS:** cualquier contenido en `sessionStorage` sigue expuesto ante XSS en el origen, y los E2E usan identidad sintética de laboratorio (no reemplazan revisión XSS/CSP, issuer/JWKS reales ni prueba con G7 compartido).
- **Plan de retiro:** migración hacia BFF con cookie `HttpOnly` / `SameSite` homologada y revisión de amenaza XSS + CSP fijada como máximo para el `15/12/2026`. Dado que dicha fecha es posterior a la entrega académica del `12/12/2026`, la conservación temporal de esta excepción para demo/despliegue conectado requiere **autorización explícita** de Seguridad/Líder y sigue bloqueada para producción hasta certificar G7 real, ingress privado/TLS, Azure Service Bus real y digests OCI fijados.

## 3. Cobertura E2E conjunta vs operaciones secundarias no cubiertas

Las suites integrales aisladas certifican en laboratorio (`17/17` real-stack, `6/6` Bulk CSV/XLSX `0/1/101/500`, `1/1` preadmisión `503`), pero no constituyen cobertura exhaustiva de toda variante secundaria. Se registran explícitamente como cobertura pendiente de ampliación sin calificarlas como fallas presentes:

- **Catalog:** activación completa de todos los supuestos desde React y edición de variantes con precisión física.
- **Taxonomy:** matriz completa de operaciones SEO y transiciones de estado más allá de creación/recarga/consulta.
- **Pricing:** rendimiento real en Azure y todos los canales bajo tráfico productivo.
- **Price Audit:** mensajería real sobre Azure Service Bus, filtros avanzados y exportaciones secundarias.
- **Promotions:** matriz combinatoria completa de alcance/exclusividad.
- **Inventory:** todas las variantes negativas y matriz extendida de permisos de traslado.
- **Combos:** flujos completos de edición, desactivación y disponibilidad derivada.
- **Bulk:** Service Bus de Azure real, saneamiento/datos en base compartida y límites extremos fuera de `0/1/101/500`.
