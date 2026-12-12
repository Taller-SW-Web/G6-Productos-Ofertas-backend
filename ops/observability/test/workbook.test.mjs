import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const EXPECTED_PARAMETERS = [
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
];

const EXPECTED_PANELS = {
  signals: 4,
  http: 1,
  dependencies: 1,
  messaging: 1,
  traces: 1,
  logs: 1,
  incidents: 3,
  ingestion: 1,
};

test('workbook H6 preserves structure, 10 items, 10 filters, and fixes 13 TimeRange expressions', () => {
  const raw = readFileSync(new URL('../workbook.json', import.meta.url), 'utf8');
  const workbook = JSON.parse(raw);

  assert.equal(workbook.version, 'Notebook/1.0');
  assert.equal(workbook.items.length, 10);

  const filters = workbook.items.find((item) => item.name === 'filters');
  assert.ok(filters, 'filters item must exist');
  assert.equal(filters.content.parameters.length, 10);
  assert.deepEqual(
    filters.content.parameters.map((param) => param.name),
    EXPECTED_PARAMETERS,
  );

  assert.equal(raw.includes('datetime({TimeRange:start})'), false);
  assert.equal(raw.includes('datetime({TimeRange:end})'), false);

  let totalCorrected = 0;
  for (const [panelName, expectedCount] of Object.entries(EXPECTED_PANELS)) {
    const panel = workbook.items.find((item) => item.name === panelName);
    assert.ok(panel, `panel ${panelName} must exist`);
    assert.equal(panel.type, 3);
    assert.equal(panel.content.timeContextFromParameter, 'TimeRange');

    const matches = panel.content.query.match(/\{TimeRange:start\} \.\. \{TimeRange:end\}/g) ?? [];
    assert.equal(
      matches.length,
      expectedCount,
      `panel ${panelName} must have ${expectedCount} corrected TimeRange expressions`,
    );
    totalCorrected += matches.length;
  }

  assert.equal(totalCorrected, 13);
});
