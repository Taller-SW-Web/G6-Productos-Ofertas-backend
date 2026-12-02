# Operación Azure — transición H5/H6

Objetivo académico vigente: Hito 6 (entrega prevista 12/12/2026); consulta [expediente H6 de Docs](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/master/hitos/HITO_6.md). Los nombres, gates, environments OIDC, variables y artefactos H5 de los workflows/scripts son identificadores técnicos conservados mientras sigan en uso, no el objetivo académico vigente.

Estado APIM fechado: APIM Chile se retiró el 29/11/2026. El frontend publicado usa Gateway HTTPS directo temporalmente y la restauración está prevista poco antes de la presentación H6. Ver [retiro](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/master/docs/RETIRADA_APIM_CHILE_2026-11-29.md) y [plan de restauración](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs/blob/master/docs/AZURE_APIM_CHILE_RESTORE_2026-11-29.md). No se declara ejecución runtime posterior al retiro sin evidencia.

La ruta operativa vigente de publicación y despliegue usa Azure Container Apps H5 y se documenta en [`container-apps/README.md`](container-apps/README.md). El flujo conserva validación del SHA exacto de `master`, CI exitosa, auditoría de dependencias, publicación GHCR inmutable, gates del environment, OIDC, despliegue, smoke y recuperación por digest.

La mensajería interna H5 usa Azure Service Bus Basic. El piloto Pricing → Price Audit tiene alcance parcial y evidencia propia en [`service-bus/CLOUD_PILOT.md`](service-bus/CLOUD_PILOT.md); no demuestra una migración funcional general, producción, grants G7 ni homologación externa.

La infraestructura Oracle/VM y Compose fue retirada del carril operativo. Los documentos históricos y los contratos H4 se conservan en el repositorio de Docs; no ejecutar sus procedimientos como despliegues vigentes. Esta retirada no cambia seguridad, identidad G7, APIM, contratos, handlers ni migraciones.
