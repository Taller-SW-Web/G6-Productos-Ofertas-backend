# Procedencia de las evidencias

Los JSON versionados de este directorio son **históricos**, anteriores a las correcciones OBS345-01/02/03. No son resultados finales del HEAD actual.

| Fuente                        | Procedencia y límite                                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quality.json                  | Comandos locales previos al primer commit, con cambios sobre baseSha. Sin hash del árbol probado: no acredita un SHA exacto. Incluye un enlace separado a CI de la revisión previa. |
| local.json y trace-graph.json | Laboratorio y grafo del árbol sin commit de la entrega inicial; misma limitación. No certifican las regresiones nuevas.                                                             |
| azure-read-only.json          | Snapshot fechado de esquemas, consultas y recursos mediante lectura Azure; no prueba despliegue ni ingesta de ninguna revisión.                                                     |
| audit-pr.json                 | Estado fechado de PR concurrentes; no se repite la auditoría ni se infiere el estado actual.                                                                                        |

La revisión previa sí tiene evidencia inmutable de CI en [run 46710198747](https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend/actions/runs/46710198747), artefacto `observabilidad-8d8d14f0f4bd715e86d94ad7e770eba51cc202ae`: HEAD origen `8d8d14f0f4bd715e86d94ad7e770eba51cc202ae`, checkout de merge probado `b2bf21de34437dc979a36e2af739a383c343c1c0`. Es historia, no aceptación de la revisión nueva.

## Evidencia de la revisión que se evalúa

El workflow H6 escribe reportes nuevos solo en `generated/` (ignorado por Git) y publica exclusivamente esos reportes como artefacto `observabilidad-<sourceHead>`. Cada reporte identifica `checkoutSha`, `sourceHead`, `hasUncommittedChanges`, `runId`, `runAttempt` y fecha. Para pull_request, checkout puede ser el merge de prueba; para workflow_dispatch sobre la rama, es el SHA ejecutado. Los resultados se leen del run terminado, nunca se sustituyen por un literal PENDING ni por resultados de otro SHA.

`generated/quality.json` registra los resultados reales de los pasos de ese workflow, no afirma el resultado de los demás workflows obligatorios. `azure-exporter.json` es la prueba HTTPS local del SDK Azure: no es ingesta real Azure. `local.json` y `trace-graph.json` corresponden al laboratorio de esa ejecución.

Para localizar el artefacto correcto:

```powershell
gh run list --workflow observabilidad-h6.yml --commit <HEAD-completo> --json databaseId,headSha,status,conclusion,url
gh run download <RUN_ID-verificado> --name observabilidad-<HEAD-completo> --dir <directorio-de-evidencia>
```

Confirmar SHA y conclusión antes de atribuir PASS. El PR enlaza los runs finales después de terminarlos; no se intenta guardar el SHA de un commit dentro del propio commit ni se necesita otro commit para actualizar resultados.
