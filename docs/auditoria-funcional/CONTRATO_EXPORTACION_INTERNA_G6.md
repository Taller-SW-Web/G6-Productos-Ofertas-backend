# Exportación Bulk HTTP interna de G6 · v1

Las rutas de esta tabla requieren el JWT del worker de Bulk. El manifiesto público del Gateway conserva sus operaciones y credenciales G7 para solicitar, consultar y descargar un archivo propio.

| Dueño | Método y ruta bajo /internal/v1/bulk-export | Request y respuesta 200 |
|---|---|---|
| Poma · Catálogo | GET /productos | pagina y tamanio (máximo 100). Retorna items, pagina, tamanio y total. Solo productos ACTIVO elegibles. Identificadores product_id, sku_base, tiene_variantes, name, description, categoria_id, marca_id y tipo_producto_id. |
| Poma · Catálogo | GET /productos/{productId}/variantes | UUID, pagina y tamanio (máximo 100). Retorna items con sku y status ACTIVA y meta con pagina, tamanio y total. Solo para productos activos. |
| Vera · Pricing | POST /precios | JSON con at ISO 8601 y targets de 1–100 entradas únicas {sku, productId, isVariant} procedentes de las lecturas privadas de Catálogo. Devuelve items con precios globales en el corte [valid_from, valid_until), en el DTO comercial existente. Los SKU sin precio aplicable se enumeran en missing. Bulk exige que items y missing cubran exactamente los SKU solicitados. Esta lectura no muta estado. |
| Taco · Inventario | GET /saldos | pagina y tamanio (máximo 100). Retorna items con sku, ubicacion.locationId, onHand, reserved y blocked, y meta con pagina, tamanio y total. Bulk conserva solo los SKU elegibles de su trabajo. |

Los errores HTTP invalidan la lectura. Validación 400, credencial inválida 401, permiso faltante 403, producto ausente 404, dependencia no disponible 503. Una falla después de admitir el trabajo impide publicar un archivo completo. El adaptador limita respuesta JSON a 8 MiB, rechaza redirecciones, y el worker cancela cada lectura de página a los 15 s y limita el archivo a 100 000 filas y 64 MiB. No hay reenvío automático de solicitudes de exportación humanas.

## Configuración por servicio

- Bulk recibe G6_INTERNAL_BULK_EXPORT_KID, G6_INTERNAL_BULK_EXPORT_PRIVATE_KEY (PEM de RSA 2048 bits o más), G6_INTERNAL_BULK_EXPORT_CATALOG_ORIGIN, G6_INTERNAL_BULK_EXPORT_PRICING_ORIGIN, G6_INTERNAL_BULK_EXPORT_INVENTORY_ORIGIN y G6_INTERNAL_BULK_EXPORT_ALLOWED_ORIGINS (orígenes exactos separados por comas). Se exigen orígenes distintos y HTTPS. HTTP de loopback solo en NODE_ENV=test.
- Catálogo, Pricing e Inventario reciben G6_INTERNAL_BULK_EXPORT_PUBLIC_KEYS (objeto JSON de kid a PEM público SPKI). El Gateway, el frontend y otros servicios no reciben claves de exportación.
- Emitir en Bulk con iss g6-internal, sub bulk-svc y aud exacta g6-catalog, g6-pricing o g6-inventory. Cada destinatario exige respectivamente bulk-export:catalog:read, bulk-export:pricing:read o bulk-export:inventory:read. El JWT RS256 dura 90 s, incluye iat, nbf, exp, jti y kid, y tolera 5 s de adelanto de reloj para iat/nbf.
- Para rotar, incorporar el kid nuevo con su clave pública en los tres destinatarios antes de cambiar la clave privada y el kid en Bulk. Tras confirmar el cambio y vencer los JWT vigentes, retirar el kid anterior. Ante compromiso, retirar su clave pública inmediatamente. Inyectar los PEM fuera del repositorio.
- Para un entorno conectado, Poma, Vera y Taco validan el ingress privado y el TLS de cada proveedor antes de habilitar. La exclusión del Gateway se prueba localmente. La infraestructura conectada conserva su revisión propia.

## Admisión y consolidado

Un 503 SERVICIO_NO_DISPONIBLE emitido por Bulk antes de escribir el trabajo incluye el type de Problem Details /errores/bulk-exportacion-no-admitida/v1. El Gateway propaga ese type solo para crearExportacionGeneralProductos. Un 5xx genérico, timeout o pérdida de respuesta conserva incertidumbre. La API pública de exportación permite recuperar por export_id cuando se conoce.

Pricing usa el requested_at durable. Catálogo e Inventario se observan durante la paginación y el archivo informa la última observación por fuente. Los proveedores no publican un identificador de snapshot de dataset. Se conservan vacías las versiones de dataset y se comprueba el total, el tamaño y los duplicados detectables. Un reemplazo concurrente que mantiene total e identidades sin cambios detectables puede alterar el contenido observado entre páginas. No se afirma aislamiento entre servicios.
