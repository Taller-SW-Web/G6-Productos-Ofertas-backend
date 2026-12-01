import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const template = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const resources = Object.values(template.resources);
assert.equal(
  resources.filter((r) => r.type === 'Microsoft.Insights/workbooks').length,
  1,
);
const group = resources.find(
  (r) => r.type === 'Microsoft.Insights/actionGroups',
);
assert.ok(group);
assert.equal(template.parameters.notificationConfig.type, 'secureObject');
const http = resources.find((r) => r.name === 'ALT-H6-01');
assert.equal(http.type, 'Microsoft.Insights/scheduledQueryRules');
assert.equal(http.properties.windowSize, 'PT5M');
assert.equal(http.properties.evaluationFrequency, 'PT5M');
assert.equal(http.properties.autoMitigate, true);
assert.equal(http.properties.muteActionsDuration, 'PT1H');
assert.equal(
  http.properties.criteria.allOf[0].metricMeasureColumn,
  'ErrorRate',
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
for (const param of [
  'httpErrorPercent',
  'httpMinimumRequests',
  'baselineEvidence',
])
  assert.ok(!Object.hasOwn(template.parameters[param], 'defaultValue'));
const deadletter = resources.find((r) => r.name === 'ALT-H6-02');
assert.equal(deadletter.type, 'Microsoft.Insights/metricAlerts');
assert.equal(
  deadletter.properties.criteria.allOf[0].metricName,
  'DeadletteredMessages',
);
assert.equal(
  deadletter.properties.criteria.allOf[0].timeAggregation,
  'Maximum',
);
assert.equal(deadletter.properties.criteria.allOf[0].threshold, 0);
assert.equal(
  deadletter.properties.criteria.allOf[0].dimensions[0].name,
  'EntityName',
);
assert.equal(deadletter.properties.autoMitigate, true);
assert.equal(
  http.properties.actions.actionGroups[0],
  deadletter.properties.actions[0].actionGroupId,
);
assert.equal(template.parameters.alertsEnabled.defaultValue, false);
console.log(
  'PASS compiled ARM: one Workbook, shared secure Action Group, ALT-H6-01 and ALT-H6-02',
);
