# Prompt para Codex — validar el kit en tu PC (NO alterar Azure ni GitHub)

Trabaja en el backend G6 solo en un worktree/branch local limpio y no principal. Mi kit del Service Bus Emulator está en la carpeta extraída `g6-servicebus-local`.

Objetivos:
1. Revisa las 19 colas frente a `ops/azure/service-bus/main.bicep`, incluyendo piloto `g6.price-audit.from.pricing`.
2. Verifica Docker Compose y health 200 en `http://127.0.0.1:5300/health`; SQL Server es una dependencia aislada.
3. Revisa `backend/instalar-adaptador.mjs` y `backend/g6-local-service-bus-client.ts`. Si se ejecuta `--aplicar`, exige worktree limpio y no principal; no debilitar ninguna condición de `NODE_ENV=production` ni los controles G7.
4. Ejecuta typecheck, lint y tests. Si falla alguno, informa archivo, línea, causa y propuesta de corrección sin hacer commit.
5. Con consumidores G6 detenidos, ejecuta el smoke AMQP de 19 colas y adjunta los reportes JSON generados.
6. Habilita una pareja de microservicios con PostgreSQL local descartable y evidencia Outbox -> Queue -> Inbox/efecto, sin fingir que el smoke solo acredita la integración comercial.
7. Confirma que nunca se configura un namespace Azure real o secretos de Azure/Supabase en este kit.

No hagas commits, pushes, merges, PRs, cambios en Supabase remoto ni operaciones Azure. No reintroduzcas RabbitMQ. Devuelve matriz PASS/FAIL/BLOCKED con comandos, trazas y rutas de evidencia.
