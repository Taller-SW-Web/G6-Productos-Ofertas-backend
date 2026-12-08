import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const template = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const resources = Object.values(template.resources);
assert.equal(
  resources.filter((r) => r.type === 'Microsoft.Insights/workbooks').length,
  1,
);
assert.ok(!resources.some((r) => r.type === 'Microsoft.Insights/actionGroups'));
const http = resources.find((r) => r.name === 'ALT-H6-01');
assert.equal(http.type, 'Microsoft.Insights/scheduledQueryRules');
assert.equal(http.properties.windowSize, 'PT5M');
assert.equal(http.properties.evaluationFrequency, 'PT5M');
assert.equal(http.properties.autoMitigate, true);
assert.equal(http.properties.muteActionsDuration, 'PT1H');
assert.equal(
  http.properties.criteria.allOf[0].metricMeasureColumn,
  'Errors5xx',
);
const queryVariable = http.properties.criteria.allOf[0].query.match(
  /variables\('([^']+)'\)/,
)?.[1];
assert.match(
  queryVariable
    ? template.variables[queryVariable]
    : http.properties.criteria.allOf[0].query,
  /between \(500 \.\. 599\)/,
);
assert.equal(
  http.properties.criteria.allOf[0].dimensions[0].name,
  'AppRoleName',
);
assert.equal(template.parameters.httpErrorCountThreshold.defaultValue, 0);
assert.equal(template.parameters.alertsEnabled.defaultValue, false);
const ingestion = resources.find((r) => r.name === 'ALT-H6-03');
assert.equal(ingestion.type, 'Microsoft.Insights/scheduledQueryRules');
assert.equal(ingestion.properties.windowSize, 'PT24H');
assert.equal(ingestion.properties.evaluationFrequency, 'PT1H');
assert.equal(
  ingestion.properties.criteria.allOf[0].metricMeasureColumn,
  'BilledBytes',
);
assert.equal(
  ingestion.properties.criteria.allOf[0].threshold,
  "[parameters('dailyIngestionAlertThresholdBytes')]",
);
assert.equal(template.parameters.dailyIngestionAlertThresholdBytes.defaultValue, 500000000);
assert.equal(
  resources.find((r) => r.name === 'ALT-H6-03').condition,
  "[parameters('alertsEnabled')]",
);
assert.ok(!resources.some((r) => r.name === 'ALT-H6-02'));
const diagnostics = resources.find(
  (r) => r.type === 'Microsoft.Insights/diagnosticSettings',
);
assert.ok(diagnostics);
assert.deepEqual(
  diagnostics.properties.logs.map((entry) => entry.category).sort(),
  [
    'ContainerAppConsoleLogs',
    'ContainerAppSystemLogs',
  ].sort(),
);
console.log(
  'PASS compiled ARM: Workbook, existing Action Group, ACA diagnostics, conditional HTTP/ingestion alerts; DLQ rules left untouched',
);
