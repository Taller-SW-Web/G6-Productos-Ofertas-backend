# Guía de mantenimiento del kit local

Este archivo describe cómo mantener el artefacto `ops/local-db`. Las instrucciones normativas del Backend, los contratos oficiales de Docs y las decisiones de arquitectura tienen precedencia. Este kit solo aprovisiona una base Docker local; nunca autoriza operaciones sobre Supabase, Azure ni datos compartidos.

## Cambios

- Conserva las migraciones históricas inmutables. Reutilízalas como fuente y expresa incompatibilidades con transformaciones locales acotadas y registradas en el manifiesto.
- No agregues credenciales, dumps, el ZIP recibido, SQL consolidado generado (`salida/`) ni fuentes clonadas (`fuentes/`).
- Mantén el instalador limitado a `127.0.0.1`, base `g6_local`, PostgreSQL 17 y contenedor etiquetado por el kit. Las credenciales deben ser aleatorias e ignoradas por Git.
- El seed debe ser sintético, transaccional, idempotente solo mediante el flujo validado del instalador, y respetar triggers, constraints, permisos y contratos. No simules una entrega real al broker mediante el estado persistido.
- Actualiza pruebas enfocadas del generador/instalador cuando cambies su comportamiento. Ejecuta además una instalación limpia real en PostgreSQL 17 para certificar cambios SQL.
- Documenta límites explícitos de integración: PostgreSQL local no incluye Supabase Auth/Storage ni prueba la integración Azure Service Bus o los microservicios.
