import {
  initialize,
  shutdownTelemetry,
  logFields,
  services,
} from '../runtime.mjs';
const service = process.env.H6_SERVICE;
if (!services.includes(service)) throw new Error('TEST_SERVICE_INVALID');
await initialize(service);
await initialize(service);
process.stderr.write('H6_INITIALIZED\n');
const { createServer } = await import('node:http');
const { once } = await import('node:events');
const { Pool } = await import('pg');
const { trace } = await import('@opentelemetry/api');
const pool = process.env.H6_PG_URL
  ? new Pool({ connectionString: process.env.H6_PG_URL })
  : undefined;
let writes = 0;
const server = createServer(async (req, res) => {
  process.stderr.write('H6_REQUEST\n');
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/write') writes++;
    if (path === '/upload') {
      for await (const chunk of req) {
        void chunk;
      }
    }
    if (path === '/stream') {
      res.write('stream-');
      res.end('complete');
      return;
    }
    if (path === '/slow')
      await new Promise((resolve) => setTimeout(resolve, 200));
    if (path === '/sql')
      await pool.query('select $1::text as value', [
        'sensitive-payload-must-not-export',
      ]);
    if (path === '/sql-error')
      await pool.query('select sensitive_secret_sql_must_not_export');
    if (path === '/forward')
      await fetch(process.env.H6_UPSTREAM + '/sql', {
        headers: { 'x-correlation-id': req.headers['x-correlation-id'] ?? '' },
      });
    if (path === '/exception')
      throw new Error('sensitive-payload-must-not-export');
    const status = Number(path.slice(1));
    res.statusCode = status >= 200 && status <= 599 ? status : 200;
  } catch (error) {
    trace.getActiveSpan()?.recordException(error);
    res.statusCode = 503;
  }
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      writes,
      service,
      correlationId: req.headers['x-correlation-id'] ?? null,
    }),
  );
  logFields('info', {
    correlationId: req.headers['x-correlation-id'],
    status: res.statusCode,
    body: 'sensitive-payload-must-not-export',
    password: 'sensitive-payload-must-not-export',
    authorization: 'Bearer sensitive-payload-must-not-export',
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.send?.({ port: server.address().port });
process.on('message', async (message) => {
  if (message !== 'stop') return;
  process.stderr.write('H6_STOPPING\n');
  await new Promise((resolve) => server.close(resolve));
  await pool?.end();
  await shutdownTelemetry();
  process.send?.({
    stopped: true,
    resources: process.getActiveResourcesInfo(),
    blockedNonLocalConnections:
      globalThis[Symbol.for('g6.test.blockedConnections')] ?? 0,
  });
  process.disconnect();
});
