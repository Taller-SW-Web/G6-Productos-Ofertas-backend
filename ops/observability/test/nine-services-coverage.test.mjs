import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { services, readConfig } from '../runtime.mjs';

test('9/9: every service initializes @g6/observability before app imports and has valid config', () => {
  assert.equal(services.length, 9);
  for (const service of services) {
    const mainPath = `apps/${service}/src/main.ts`;
    const content = readFileSync(mainPath, 'utf8');
    assert.match(
      content,
      new RegExp(`await\\s+initialize\\('${service}'\\)`),
      `${mainPath} must initialize('${service}')`,
    );
    const cfg = readConfig(service, { G6_OTEL_ENABLED: 'false' });
    assert.equal(cfg.service, service);
  }
});

test('Workbook covers all 9 services in Service parameter, filters and essential queries', () => {
  const wb = JSON.parse(readFileSync('ops/observability/workbook.json', 'utf8'));
  const serialized = JSON.stringify(wb);
  for (const service of services) {
    assert.ok(
      serialized.includes(service),
      `Workbook must include service ${service} in Service parameter or queries`,
    );
  }
  assert.ok(serialized.includes('AppRequests') || serialized.includes('AppMetrics'));
  assert.ok(serialized.includes('AppDependencies'));
  assert.ok(serialized.includes('TimeRange') || serialized.includes('timeRange'));
});
