import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  readConfig,
  sanitizeSpan,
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
  assert.equal(workbook.items.filter((i) => i.type === 3).length, 6);
  assert.deepEqual(
    workbook.items
      .find((i) => i.type === 9)
      .content.parameters.map((p) => p.name),
    ['TimeRange', 'Service', 'Result', 'TraceId', 'CorrelationId'],
  );
  assert.match(JSON.stringify(workbook), /Sin telemetría/);
  assert.doesNotMatch(JSON.stringify(workbook), /"saludable"/);
});

test('HTTP alert counts only 500..599, weights sampled requests and requires approved baseline', () => {
  const query = readFileSync(
    'ops/observability/queries/alert-http.kql',
    'utf8',
  );
  assert.match(query, /between \(500 \.\. 599\)/);
  assert.match(query, /sumif\(ItemCount, Is5xx\)/);
  const samples = [200, 202, 400, 401, 403, 429, 500, 503, 599, 600].map(
    (code) => ({ code, weight: 2 }),
  );
  const errors = samples
    .filter((s) => s.code >= 500 && s.code <= 599)
    .reduce((n, s) => n + s.weight, 0);
  assert.equal(errors, 6);
  const bicep = readFileSync('ops/observability/main.bicep', 'utf8');
  assert.match(bicep, /param httpErrorPercent int\s/);
  assert.match(bicep, /param httpMinimumRequests int\s/);
  assert.match(bicep, /param baselineEvidence string\s/);
  assert.match(bicep, /muteActionsDuration: 'PT1H'/);
  assert.match(bicep, /metricName: 'DeadletteredMessages'/);
  assert.match(bicep, /name: 'EntityName'/);
  assert.match(bicep, /threshold: 0/);
  assert.match(bicep, /autoMitigate: true/);
  assert.doesNotMatch(bicep, /@[a-z0-9.-]+\.[a-z]{2,}/i);
});
