import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  readConfig,
  sanitizeConsoleLine,
  sanitizeSpan,
  normalizeDiagnosticRecord,
  services,
  destinations,
} from '../runtime.mjs';

test('configuration validates every control and is disabled by default', () => {
  for (const service of services)
    assert.equal(readConfig(service, {}).enabled, false);
  for (const env of [
    { G6_OTEL_ENABLED: 'yes' },
    { G6_OTEL_SAMPLING_RATIO: 'NaN' },
    { G6_OTEL_SAMPLING_RATIO: '1.1' },
    { G6_OTEL_SHUTDOWN_MS: '0' },
    { G6_OTEL_ATTRIBUTE_LIMIT: '999' },
    { G6_SERVICE_VERSION: 'Bearer secret' },
    { G6_OTEL_ENVIRONMENT: 'user@email' },
    { G6_OTEL_TRUST_INCOMING: 'yes' },
    { G6_OTEL_LOG_LEVEL: 'payload' },
    { G6_OTEL_ENABLED: 'true', G6_OTEL_EXPORTER: 'azure' },
    {
      G6_OTEL_ENABLED: 'true',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://remote.example',
    },
  ])
    assert.throws(() => readConfig('api-gateway', env));
});

test('nine entrypoints initialize exactly once before loading application and install shutdown', () => {
  for (const service of services) {
    const main = readFileSync(`apps/${service}/src/main.ts`, 'utf8');
    assert.equal((main.match(/await initialize\(/g) ?? []).length, 1);
    assert.ok(
      main.indexOf('await initialize') <
        main.indexOf("await import('./application.js')"),
    );
    const module = readFileSync(
      `apps/${service}/src/${service === 'catalog-svc' ? 'app' : service}.module.ts`,
      'utf8',
    );
    assert.match(module, /providers:\s*\[\s*telemetryLifecycle/);
  }
});

test('Azure exporter disables repetitive resource metrics without removing service identity', () => {
  const runtime = readFileSync('ops/observability/runtime.mjs', 'utf8');
  assert.match(runtime, /APPLICATIONINSIGHTS_OPENTELEMETRY_RESOURCE_METRIC_DISABLED = 'true'/);
  assert.match(runtime, /'service\.name': service/);
  assert.match(runtime, /'service\.version': config\.version/);
});

test('public Gateway rejects remote sampling by default while internal services trust their parent', () => {
  assert.equal(readConfig('api-gateway', {}).trust, false);
  for (const service of services.filter((s) => s !== 'api-gateway')) {
    assert.equal(readConfig(service, {}).trust, true);
  }
  assert.equal(
    readConfig('api-gateway', { G6_OTEL_TRUST_INCOMING: 'true' }).trust,
    true,
  );
  assert.equal(
    readConfig('catalog-svc', { G6_OTEL_TRUST_INCOMING: 'false' }).trust,
    false,
  );
});

test('sanitizer removes SQL, payloads, URLs, JWT, personal data, stack and dynamic names', () => {
  const secret = 'SensitivePersonPassword123';
  const span = {
    name: secret,
    attributes: {
      'db.system': 'postgresql',
      'db.statement': `select '${secret}'`,
      'db.query.parameters': secret,
      'url.full': `https://example/${secret}`,
      authorization: secret,
      'enduser.id': secret,
    },
    status: { code: 2, message: secret },
    events: [{ name: secret, attributes: { 'exception.stacktrace': secret } }],
    links: [{ attributes: { payload: secret } }],
  };
  sanitizeSpan(span);
  assert.ok(!JSON.stringify(span).includes(secret));
  assert.equal(span.attributes['db.system.name'], 'postgresql');
  assert.equal(span.attributes['error.type'], 'dependency_error');
});

test('sanitizer preserves allowlisted exception categories without retaining messages or stacks', () => {
  const secret = 'postgres://user:password@db/private';
  const span = {
    name: 'request',
    attributes: {},
    status: { code: 2, message: secret },
    events: [
      {
        name: 'exception',
        attributes: {
          'exception.type': 'PricingPersistenceError',
          'exception.message': secret,
          'exception.stacktrace': secret,
        },
      },
    ],
    links: [],
  };
  sanitizeSpan(span);
  assert.deepEqual(span.events[0].attributes, {
    'exception.type': 'PricingPersistenceError',
    'exception.message': 'persistence_error',
  });
  assert.ok(!JSON.stringify(span).includes(secret));
});

test('Azure console sanitizer keeps allowlisted Gateway diagnostics and redacts stderr', () => {
  const config = {
    service: 'api-gateway',
    environment: 'azure-chile',
    version: 'a'.repeat(40),
    revision: 'api-gateway--000001',
  };
  const safe = sanitizeConsoleLine(
    JSON.stringify({
      event: 'gateway_request',
      event_name: 'gateway.request.completed',
      correlationId: '1b671a64-40d5-491e-99b0-da01ff1f3341',
      operationId: 'consultarPrecioYDisponibilidad',
      clientId: 'marketplace',
      status: 503,
      durationMs: 24,
      failureCategory: 'tls_failure',
      authorization: 'Bearer secret-token-must-not-export',
      path: '/checkout?email=private@example.invalid',
      sql: 'select secret_sql_must_not_export',
    }),
    'stdout',
    config,
  );
  const record = JSON.parse(safe);
  assert.equal(record.event_name, 'gateway.request.completed');
  assert.equal(record.failure_category, 'tls_failure');
  assert.equal(record.status, 503);
  assert.equal(record.client_id, 'marketplace');
  assert.doesNotMatch(safe, /secret-token|private@example|secret_sql/);
  const stderr = sanitizeConsoleLine(
    'Error: ETIMEDOUT token=secret-value',
    'stderr',
    config,
  );
  const redacted = JSON.parse(stderr);
  assert.equal(redacted.event_name, 'application.console.failure');
  assert.equal(redacted.failure_category, 'timeout');
  assert.equal(redacted.severity, 'error');
  assert.doesNotMatch(stderr, /secret-value|ETIMEDOUT/);
  assert.equal(sanitizeConsoleLine('worker polling normally', 'stdout', config), '');
});

test('100% of HTTP 5xx error records have error severity independent of trace sampling', () => {
  for (const ratio of ['0', '0.1', '1']) {
    assert.equal(
      readConfig('api-gateway', {
        G6_OTEL_ENABLED: 'true',
        G6_OTEL_SAMPLING_RATIO: ratio,
        APPLICATIONINSIGHTS_CONNECTION_STRING: 'InstrumentationKey=synthetic',
      }).ratio,
      Number(ratio),
    );
  }
  const event = normalizeDiagnosticRecord({
    eventName: 'gateway.request.completed',
    status: 503,
    operationId: 'consultarPrecioComercial',
    owner: 'pricing-svc',
    clientId: 'marketplace',
    scopeRequired: 'pricing.read',
    correlationId: 'd59ff47f-e8f6-4a4f-98fc-6f635383a7cf',
    failureCategory: 'timeout',
    upstreamReached: false,
    authorization: 'Bearer secret',
    sql: 'SELECT secret',
  });
  assert.equal(event.severity, 'error');
  assert.equal(event.attributes.status, 503);
  assert.equal(event.attributes.operation_id, 'consultarPrecioComercial');
  assert.equal(event.attributes.client_id, 'marketplace');
  assert.equal(event.attributes.failure_category, 'timeout');
  assert.ok(!JSON.stringify(event).includes('secret'));
  assert.equal(normalizeDiagnosticRecord({ status: 403 }).severity, 'warn');
  assert.equal(normalizeDiagnosticRecord({ status: 200 }).severity, undefined);
});

test('Pricing 5xx has one diagnostic log owner: its HTTP filter, not the generic finish hook', () => {
  const runtime = readFileSync('ops/observability/runtime.mjs', 'utf8');
  assert.match(runtime, /identity\.service === 'pricing-svc' && status >= 500/);
  const pricingFilter = readFileSync('apps/pricing-svc/src/http/pricing-http.error.ts', 'utf8');
  assert.match(pricingFilter, /eventName: 'pricing\.http\.failure'/);
});

test('diagnostic schema carries runtime identity and only validated correlation IDs', () => {
  const valid = normalizeDiagnosticRecord({
    eventName: 'http.server.request.failed',
    status: 503,
    correlationId: 'd59ff47f-e8f6-4a4f-98fc-6f635383a7cf',
    clientId: 'marketplace',
    operationId: '/api/v1/precios/{sku}',
  }).attributes;
  assert.equal(valid.correlation_id, 'd59ff47f-e8f6-4a4f-98fc-6f635383a7cf');
  assert.equal(valid.client_id, 'marketplace');
  assert.equal(valid.operation_id, '/api/v1/precios/{sku}');
  const invalid = normalizeDiagnosticRecord({ correlationId: 'not-a-uuid', status: 503 }).attributes;
  assert.equal(invalid.correlation_id, undefined);
});

test('all 19 queues use SDK context and fixed destination dimensions', () => {
  const config = JSON.parse(
    readFileSync('ops/local-service-bus/config/Config.json', 'utf8'),
  );
  const queues = config.UserConfig.Namespaces[0].Queues.map((q) => q.Name);
  assert.deepEqual([...destinations].sort(), queues.sort());
  const span = {
    name: 'raw',
    attributes: {
      'messaging.system': 'servicebus',
      'messaging.source.name': 'g6.price-audit.from.pricing',
      'messaging.operation': 'process',
    },
    status: { code: 0 },
    events: [],
    links: [],
  };
  sanitizeSpan(span);
  assert.equal(
    span.attributes['messaging.destination.name'],
    'g6.price-audit.from.pricing',
  );
  assert.equal(span.attributes['messaging.operation.name'], 'process');
  span.attributes['messaging.destination.name'] = 'arbitrary-sku';
  sanitizeSpan(span);
  assert.equal(span.attributes['messaging.destination.name'], 'other');
});

test('Workbook has one shared definition, useful filters and no false healthy state', () => {
  const workbook = JSON.parse(
    readFileSync('ops/observability/workbook.json', 'utf8'),
  );
  assert.equal(workbook.items.filter((i) => i.type === 3).length, 8);
  assert.deepEqual(
    workbook.items
      .find((i) => i.type === 9)
      .content.parameters.map((p) => p.name),
    [
      'TimeRange',
      'Service',
      'Result',
      'TraceId',
      'CorrelationId',
      'ClientId',
      'Operation',
      'Revision',
      'HttpStatus',
      'FailureCategory',
    ],
  );
  assert.match(JSON.stringify(workbook), /Sin telemetría/);
  assert.doesNotMatch(JSON.stringify(workbook), /"saludable"/);
});

test('HTTP alert reads unsampled 5xx diagnostic events and excludes 4xx', () => {
  const query = readFileSync(
    'ops/observability/queries/alert-http.kql',
    'utf8',
  );
  assert.match(query, /between \(500 \.\. 599\)/);
  assert.match(query, /AppTraces/);
  assert.match(
    query,
    /EventName in \('http\.server\.request\.failed', 'pricing\.http\.failure', 'gateway\.request\.completed'\)/,
  );
  assert.match(query, /summarize Errors5xx=count\(\)/);
  assert.doesNotMatch(query, /AppRequests|ItemCount/);
  const bicep = readFileSync('ops/observability/main.bicep', 'utf8');
  assert.match(bicep, /param httpErrorCountThreshold int = 0/);
  assert.match(bicep, /muteActionsDuration: 'PT1H'/);
  assert.match(bicep, /ContainerAppConsoleLogs/);
  assert.match(bicep, /ContainerAppSystemLogs/);
  assert.doesNotMatch(bicep, /ContainerAppHTTPLogs/);
  assert.match(bicep, /name: 'ALT-H6-02'/);
  assert.match(bicep, /existing = \{/);
  assert.match(bicep, /autoMitigate: true/);
  assert.doesNotMatch(bicep, /@[a-z0-9.-]+\.[a-z]{2,}/i);
});

test('incident KQL locates 5xx by time and dimensions without a required correlation ID', () => {
  const query = readFileSync('ops/observability/queries/incidents.kql', 'utf8');
  assert.match(query, /TimeRange:start/);
  assert.match(query, /ClientId/);
  assert.match(query, /Operation/);
  assert.match(query, /Revision/);
  assert.match(query, /HttpStatus/);
  assert.match(query, /FailureCategory/);
  assert.match(query, /CorrelationId.*== ''/);
  assert.match(query, /OperationalEvents/);
});
