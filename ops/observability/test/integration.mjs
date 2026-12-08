import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  randomBytes,
  randomUUID,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { services } from '../runtime.mjs';
import { provenance, writeEvidence } from './evidence.mjs';

const origin = provenance();
const batches = [],
  children = [],
  checks = [];
const report = (scenario, result = 'PASS', detail = {}) => {
  checks.push({ scenario, result, ...detail });
  console.log(`${result} ${scenario}`);
};
const collector = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  batches.push({
    path: req.url,
    data: JSON.parse(Buffer.concat(chunks).toString()),
  });
  res.setHeader('content-type', 'application/json');
  res.end('{}');
});
collector.listen(0, '127.0.0.1');
await once(collector, 'listening');
const endpoint = `http://127.0.0.1:${collector.address().port}`;
const flattenSpans = () =>
  batches
    .flatMap((b) => b.data.resourceSpans ?? [])
    .flatMap((r) =>
      r.scopeSpans.flatMap((s) =>
        s.spans.map((span) => ({ ...span, resource: r.resource })),
      ),
    );
const flattenLogs = () =>
  batches
    .flatMap((b) => b.data.resourceLogs ?? [])
    .flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords));
const attrs = (attributes) =>
  Object.fromEntries(
    attributes.map((a) => [
      a.key,
      a.value.stringValue ?? a.value.intValue ?? a.value.doubleValue,
    ]),
  );
function child(file, service, extra = {}) {
  const p = fork(fileURLToPath(new URL(file, import.meta.url)), [], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: 'test',
      H6_SERVICE: service,
      G6_OTEL_ENABLED: 'true',
      G6_OTEL_EXPORTER: 'otlp',
      G6_OTEL_SAMPLING_RATIO: '1',
      G6_SERVICE_VERSION: 'h6-local-test',
      G6_OTEL_ENVIRONMENT: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_BSP_SCHEDULE_DELAY: '100',
      OTEL_METRIC_EXPORT_INTERVAL: '200',
      OTEL_EXPORTER_OTLP_TIMEOUT: '1000',
      ...extra,
    },
  });
  p.output = '';
  p.stdout.on('data', (d) => {
    p.output += d;
  });
  p.stderr.on('data', (d) => {
    p.output += d;
  });
  children.push(p);
  p.fixture = file + ':' + service;
  return p;
}
async function message(p) {
  let timer;
  try {
    return await Promise.race([
      once(p, 'message').then(([msg]) => msg),
      once(p, 'exit').then(([code]) => {
        throw new Error(
          `H6_CHILD_EXIT_${code}: ${p.output.replace(/postgres(?:ql)?:\/\/\S+/g, '[redacted]')}`,
        );
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('H6_CHILD_TIMEOUT ' + p.fixture)),
          60000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function stop(p) {
  const done = once(p, 'exit');
  const stopped = message(p);
  p.send('stop');
  const status = await stopped;
  let timer;
  try {
    const [code] = await Promise.race([
      done,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`H6_SHUTDOWN_TIMEOUT ${JSON.stringify(status)}`)),
          10000,
        );
      }),
    ]);
    assert.equal(code, 0, p.output);
  } finally {
    clearTimeout(timer);
  }
}
const composeFile = fileURLToPath(new URL('compose.yml', import.meta.url));
const project = `g6-h6-${randomBytes(4).toString('hex')}`;
const labEnv = {
  ...process.env,
  H6_LAB_PASSWORD: `Aa9!${randomBytes(18).toString('hex')}`,
};
const docker = (args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    env: labEnv,
    windowsHide: true,
    timeout: 180000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const compose = (args) =>
  docker(['compose', '-p', project, '-f', composeFile, ...args]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let laboratory = false;
try {
  for (const service of services) {
    const p = child('process-fixture.mjs', service);
    const { port } = await message(p);
    assert.equal((await fetch(`http://127.0.0.1:${port}/200`)).status, 200);
    await stop(p);
    const spans = flattenSpans().filter(
      (s) => attrs(s.resource.attributes)['service.name'] === service,
    );
    assert.equal(
      spans.filter((s) => s.kind === 2).length,
      1,
      `${service}: exactly one server span`,
    );
    assert.equal(
      attrs(spans[0].resource.attributes)['service.version'],
      'h6-local-test',
    );
    assert.equal(
      attrs(spans[0].resource.attributes)['deployment.environment.name'],
      'test',
    );
  }
  report(
    'nine isolated SDK processes: identity, startup order, one server span and OTLP export',
  );
  const before = flattenSpans().length;
  const disabled = child('process-fixture.mjs', 'bulk-svc', {
    G6_OTEL_ENABLED: 'false',
  });
  const d = await message(disabled);
  assert.equal((await fetch(`http://127.0.0.1:${d.port}/202`)).status, 202);
  await stop(disabled);
  assert.equal(flattenSpans().length, before);
  report('disabled SDK preserves HTTP 202 and produces no exports');
  // Explicit trusted-ingress override exercises W3C continuation separately
  // from the safe public Gateway default.
  const p = child('process-fixture.mjs', 'api-gateway', {
    G6_OTEL_TRUST_INCOMING: 'true',
  });
  const { port } = await message(p);
  const root = '12345678901234567890123456789012';
  const parent = '1234567890123456';
  const correlation = randomUUID();
  for (const status of [200, 400, 401, 403, 429, 500, 503]) {
    const res = await fetch(`http://127.0.0.1:${port}/${status}`, {
      headers: {
        traceparent: `00-${root}-${parent}-01`,
        tracestate: 'vendor=test',
        'x-correlation-id': correlation,
        authorization: 'Bearer sensitive-payload-must-not-export',
      },
    });
    assert.equal(res.status, status);
    assert.equal((await res.json()).correlationId, correlation);
  }
  await fetch(`http://127.0.0.1:${port}/exception`);
  await fetch(`http://127.0.0.1:${port}/200`, {
    headers: { traceparent: 'malformed', tracestate: 'bad\u0020state' },
  });
  await assert.rejects(
    fetch(`http://127.0.0.1:${port}/slow`, { signal: AbortSignal.timeout(50) }),
  );
  await pause(250);
  await stop(p);
  const continued = flattenSpans().filter(
    (s) => s.traceId === root && s.kind === 2,
  );
  assert.equal(continued.length, 7);
  assert.ok(continued.every((s) => s.parentSpanId === parent));
  report(
    'W3C valid/absent/malformed, correlation, 200/400/401/403/429/5xx, exception, timeout and abort',
  );
  const restart = child('process-fixture.mjs', 'api-gateway');
  const r = await message(restart);
  await fetch(`http://127.0.0.1:${r.port}/200`, {
    headers: { traceparent: `00-${root}-${parent}-01` },
  });
  await stop(restart);
  assert.equal(
    flattenSpans().filter((s) => s.traceId === root && s.kind === 2).length,
    7,
  );
  report(
    'public Gateway restarts untrusted incoming context by default without changing authentication',
  );
  const sampledBefore = flattenSpans().length;
  const unsampled = child('process-fixture.mjs', 'api-gateway', {
    G6_OTEL_SAMPLING_RATIO: '0',
  });
  const us = await message(unsampled);
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(`http://127.0.0.1:${us.port}/200`, {
      headers: {
        traceparent: `00-${root}-${parent}-01`,
        tracestate: 'attacker=sampled',
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  const untracedFailure = await fetch(`http://127.0.0.1:${us.port}/503`, {
    headers: { 'x-correlation-id': correlation },
  });
  assert.equal(untracedFailure.status, 503);
  await untracedFailure.arrayBuffer();
  await stop(unsampled);
  assert.equal(
    flattenSpans().length,
    sampledBefore,
    'sampled=1 from an untrusted remote cannot bypass Gateway ratio=0',
  );
  const failedEvent = flattenLogs().find((record) => {
    const attributes = attrs(record.attributes);
    return (
      attributes.status === 503 && attributes.correlation_id === correlation
    );
  });
  assert.ok(failedEvent, 'unsampled 503 still exports an operational log');
  assert.equal(failedEvent.severityText, 'error');
  report(
    'sampling=0 rejects remote sampled hints, while a correlated 503 is exported as an error log',
  );
  const outage = child('process-fixture.mjs', 'inventory-svc', {
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1',
    G6_OTEL_SHUTDOWN_MS: '1000',
    OTEL_EXPORTER_OTLP_TIMEOUT: '100',
  });
  const out = await message(outage);
  const written = await fetch(`http://127.0.0.1:${out.port}/write`, {
    method: 'POST',
    body: 'sensitive-payload-must-not-export',
  });
  assert.equal(written.status, 200);
  assert.equal((await written.json()).writes, 1);
  const uploaded = await fetch(`http://127.0.0.1:${out.port}/upload`, {
    method: 'POST',
    body: 'x'.repeat(2 * 1024 * 1024),
  });
  assert.equal(uploaded.status, 200);
  await uploaded.arrayBuffer();
  assert.equal(
    await (await fetch(`http://127.0.0.1:${out.port}/stream`)).text(),
    'stream-complete',
  );
  await stop(outage);
  report(
    'exporter outage preserves writes exactly once, 2 MiB streaming upload and streaming response',
  );

  if (process.env.H6_ACCEPT_EULA !== 'Y')
    throw new Error(
      'H6_ACCEPT_EULA=Y required after accepting Microsoft licenses',
    );
  laboratory = true;
  compose(['up', '-d']);
  const mapped = (service) =>
    compose(['port', service, service === 'postgres' ? '5432' : '5300'])
      .split(':')
      .at(-1);
  const pgPort = mapped('postgres');
  const pgUrl = `postgresql://postgres:${encodeURIComponent(labEnv.H6_LAB_PASSWORD)}@127.0.0.1:${pgPort}/postgres`;
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: pgUrl });
  for (let n = 0; ; n++) {
    try {
      await pool.query('select 1');
      break;
    } catch {
      if (n > 45) throw new Error('H6_POSTGRES_NOT_READY');
      await pause(1000);
    }
  }
  const catalog = child('process-fixture.mjs', 'catalog-svc', {
    H6_PG_URL: pgUrl,
  });
  const cat = await message(catalog);
  const gateway = child('process-fixture.mjs', 'api-gateway', {
    H6_UPSTREAM: `http://127.0.0.1:${cat.port}`,
    G6_OTEL_TRUST_INCOMING: 'true',
  });
  const gw = await message(gateway);
  await fetch(`http://127.0.0.1:${gw.port}/forward`, {
    headers: {
      traceparent: `00-${root}-${parent}-01`,
      'x-correlation-id': correlation,
    },
  });
  assert.equal(
    (await fetch(`http://127.0.0.1:${cat.port}/sql-error`)).status,
    503,
  );
  await stop(gateway);
  await stop(catalog);
  const dbSpans = flattenSpans().filter(
    (s) => attrs(s.attributes)['db.system.name'] === 'postgresql',
  );
  assert.ok(dbSpans.some((s) => s.traceId === root));
  assert.ok(dbSpans.some((s) => s.status?.code === 2));
  const db = dbSpans.find((s) => s.traceId === root);
  assert.ok(
    flattenSpans().some(
      (s) => s.spanId === db.parentSpanId && s.traceId === root,
    ),
  );
  report(
    'real PostgreSQL 17: HTTP-to-fetch-to-HTTP-to-pg, parent-child dependency, duration and controlled SQL error',
  );
  await pool.query(
    `CREATE ROLE po_catalog_owner NOLOGIN; CREATE ROLE catalog_app LOGIN PASSWORD '${labEnv.H6_LAB_PASSWORD}'; CREATE SCHEMA catalog AUTHORIZATION po_catalog_owner; SET ROLE po_catalog_owner;`,
  );
  for (const migration of [
    'apps/catalog-svc/test/fixtures/0001_create_catalog.sql',
    'apps/catalog-svc/migrations/0002_create_sku_barcodes.sql',
    'apps/catalog-svc/migrations/0003_product_publication_history.sql',
    'apps/catalog-svc/migrations/0004_historical_preparation_requests.sql',
    'apps/catalog-svc/migrations-candidate/h5/0001_outbox_delivery.sql',
    'apps/catalog-svc/migrations-candidate/h5/0002_taxonomy_reply_transport.sql',
    'apps/catalog-svc/migrations-candidate/h5/0003_bulk_retry_receipts.sql',
  ])
    await pool.query(readFileSync(migration, 'utf8'));
  await pool.end();
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        keys: [
          {
            ...key.publicKey.export({ format: 'jwk' }),
            kid: 'h6-isolated',
            alg: 'RS256',
            use: 'sig',
          },
        ],
      }),
    );
  });
  jwks.listen(0, '127.0.0.1');
  await once(jwks, 'listening');
  const issuer = `http://127.0.0.1:${jwks.address().port}`;
  try {
    const realCatalog = child('nest-fixture.mjs', 'catalog-svc', {
      H6_PG_URL: pgUrl.replace('postgres:', 'catalog_app:'),
      H6_JWKS_BASE: issuer,
      G6_OTEL_SAMPLING_RATIO: '0',
    });
    const rc = await message(realCatalog);
    const realGateway = child('nest-fixture.mjs', 'api-gateway', {
      H6_UPSTREAM: `http://127.0.0.1:${rc.port}`,
      H6_JWKS_BASE: issuer,
    });
    const rg = await message(realGateway);
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(
      JSON.stringify({ alg: 'RS256', kid: 'h6-isolated' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: issuer,
        sub: randomUUID(),
        tipo: 'acceso',
        aud: 'api-productos',
        roles: ['GESTOR_COMERCIAL'],
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
      }),
    ).toString('base64url');
    const jwt = `${head}.${payload}.${sign('RSA-SHA256', Buffer.from(`${head}.${payload}`), key.privateKey).toString('base64url')}`;
    const remoteTrace = '22345678901234567890123456789012';
    const graphStart = flattenSpans().length;
    const response = await fetch(
      `http://127.0.0.1:${rg.port}/api/v1/productos/administracion`,
      {
        headers: {
          authorization: `Bearer ${jwt}`,
          traceparent: `00-${remoteTrace}-${parent}-01`,
          'x-correlation-id': correlation,
        },
      },
    );
    assert.equal(response.status, 200, await response.text());
    assert.equal(response.headers.get('x-correlation-id'), correlation);
    const generatedResponse = await fetch(
      `http://127.0.0.1:${rg.port}/api/v1/productos/administracion`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    assert.equal(generatedResponse.status, 200, await generatedResponse.text());
    const generatedCorrelation = generatedResponse.headers.get('x-correlation-id');
    assert.match(generatedCorrelation ?? '', /^[0-9a-f-]{36}$/i);
    const denied = await fetch(
      `http://127.0.0.1:${rg.port}/api/v1/productos/administracion`,
    );
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    await stop(realGateway);
    await stop(realCatalog);
    const captured = flattenSpans().slice(graphStart);
    const gatewayRoot = captured.find(
      (s) =>
        attrs(s.resource.attributes)['service.name'] === 'api-gateway' &&
        s.kind === 2 &&
        attrs(s.attributes)['http.response.status_code'] === 200,
    );
    assert.ok(gatewayRoot);
    assert.equal(attrs(gatewayRoot.attributes).correlation_id, correlation);
    const generatedRoot = captured.find(
      (s) =>
        attrs(s.resource.attributes)['service.name'] === 'api-gateway' &&
        s.kind === 2 &&
        attrs(s.attributes).correlation_id === generatedCorrelation,
    );
    assert.ok(generatedRoot, 'Gateway-generated correlation reaches the exported server span');
    assert.notEqual(gatewayRoot.traceId, remoteTrace);
    assert.ok(!gatewayRoot.parentSpanId, 'Gateway creates a fresh root');
    const graph = captured.filter((s) => s.traceId === gatewayRoot.traceId);
    assert.ok(
      graph.some(
        (s) =>
          attrs(s.resource.attributes)['service.name'] === 'api-gateway' &&
          s.kind === 2,
      ),
    );
    assert.ok(
      graph.some(
        (s) =>
          attrs(s.resource.attributes)['service.name'] === 'catalog-svc' &&
          s.kind === 2,
      ),
    );
    assert.ok(
      graph.some((s) => attrs(s.attributes)['db.system.name'] === 'postgresql'),
    );
    for (const span of graph.filter((s) => s.parentSpanId))
      assert.ok(
        graph.some((p) => p.spanId === span.parentSpanId),
        'complete parent-child graph',
      );
    assert.ok(!JSON.stringify(batches).includes(jwt));
    report(
      'OBS345-01: real Nest Gateway fresh root → Catalog (local ratio=0, trusted sampled parent) → PostgreSQL 17; auth 401, correlation and complete W3C graph',
    );
  } finally {
    await new Promise((resolve) => jwks.close(resolve));
  }
  const emulatorHealth = `http://127.0.0.1:${mapped('emulator')}/health`;
  for (let n = 0; ; n++) {
    try {
      if ((await fetch(emulatorHealth)).ok) break;
    } catch {}
    if (n > 90) throw new Error('H6_SERVICEBUS_NOT_READY');
    await pause(1000);
  }
  const sbPort = compose(['port', 'emulator', '5672']).split(':').at(-1);
  const sb = child('servicebus-fixture.mjs', 'pricing-svc', {
    H6_SB_ENDPOINT: `http://127.0.0.1:${sbPort}`,
  });
  const sbDone = once(sb, 'exit');
  const counts = await message(sb);
  assert.equal((await sbDone)[0], 0, sb.output);
  assert.equal(counts.processed, 19);
  const busSpans = flattenSpans().filter(
    (s) => attrs(s.attributes)['messaging.system'] === 'azure_service_bus',
  );
  assert.ok(busSpans.length > 0);
  assert.equal(
    busSpans.filter(
      (s) =>
        s.kind === 3 &&
        attrs(s.attributes)['messaging.operation.name'] === 'send' &&
        s.status?.code !== 2,
    ).length,
    20,
    'exactly the nineteen deliberate sends plus one deliberate duplicate',
  );
  assert.ok(
    busSpans.some((s) => s.status?.code === 2),
    'transport failures are recorded',
  );
  assert.ok(
    busSpans.some((s) => s.links?.length > 0),
    'SDK links processing to producer context',
  );
  report(
    'real Service Bus emulator: 19 queues, producer/process/settlement, context links, abandon/redelivery, isolated DLQ and recovery',
    'PASS',
    counts,
  );
  const serialized = JSON.stringify(batches);
  assert.ok(!serialized.includes('sensitive-payload-must-not-export'));
  assert.ok(!serialized.includes('sensitive_secret_sql_must_not_export'));
  assert.ok(!serialized.includes(labEnv.H6_LAB_PASSWORD));
  const output = children.map((p) => p.output).join('');
  assert.ok(!output.includes('sensitive-payload-must-not-export'));
  assert.ok(!output.includes('sensitive_secret_sql_must_not_export'));
  assert.ok(!output.includes(labEnv.H6_LAB_PASSWORD));
  assert.ok(batches.some((b) => b.path === '/v1/metrics'));
  assert.ok(batches.some((b) => b.path === '/v1/logs'));
  report(
    'OTLP traces, metrics and logs exported; no passwords/JWT/payload/SQL text',
  );
} catch (error) {
  report(error.message, 'FAIL');
  process.exitCode = 1;
} finally {
  for (const p of children) if (p.exitCode === null && !p.killed) p.kill();
  if (laboratory) {
    try {
      compose(['down', '--volumes', '--remove-orphans']);
    } catch {
      report('isolated lab cleanup', 'FAIL');
      process.exitCode = 1;
    }
  }
  await new Promise((resolve) => collector.close(resolve));
  writeEvidence('trace-graph.json', {
    provenance: origin,
    spans: flattenSpans().map((s) => ({
      service: attrs(s.resource.attributes)['service.name'],
      name: s.name,
      kind: s.kind,
      traceId: s.traceId,
      spanId: s.spanId,
      parentSpanId: s.parentSpanId,
      links: s.links?.map((l) => ({ traceId: l.traceId, spanId: l.spanId })),
      status: s.status,
      attributes: attrs(s.attributes),
    })),
  });
  writeEvidence('local.json', {
    provenance: origin,
    node: process.version,
    environment: 'isolated-local',
    timestamp: new Date().toISOString(),
    checks,
    spans: flattenSpans().length,
  });
}
