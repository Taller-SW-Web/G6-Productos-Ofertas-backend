import test from 'node:test';
import assert from 'node:assert/strict';

function validateDiagnosticSetting(setting, expectedWorkspaceId) {
  if (!setting || setting.name !== 'g6-h6-centralized-logs') {
    return { valid: false, reason: 'missing_or_wrong_name' };
  }
  const data = setting.properties ?? setting;
  const logs = Array.isArray(data.logs) ? data.logs : [];
  const wsId = data.workspaceId ?? setting.workspaceId;
  const consoleEnabled = logs.some((l) => l.category === 'ContainerAppConsoleLogs' && l.enabled === true);
  const systemEnabled = logs.some((l) => l.category === 'ContainerAppSystemLogs' && l.enabled === true);
  const httpEnabled = logs.some((l) => l.category === 'ContainerAppHTTPLogs' && l.enabled === true);
  return {
    valid: wsId === expectedWorkspaceId && consoleEnabled && systemEnabled && !httpEnabled,
    consoleEnabled,
    systemEnabled,
    httpEnabled,
  };
}

test('certify-azure diagnostic setting: supports root-level and properties-nested JSON and rejects wrong workspace', () => {
  const ws = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/law';
  const rootJson = {
    name: 'g6-h6-centralized-logs',
    workspaceId: ws,
    logs: [
      { category: 'ContainerAppConsoleLogs', enabled: true },
      { category: 'ContainerAppSystemLogs', enabled: true },
    ],
  };
  assert.equal(validateDiagnosticSetting(rootJson, ws).valid, true);

  const nestedJson = {
    name: 'g6-h6-centralized-logs',
    properties: {
      workspaceId: ws,
      logs: [
        { category: 'ContainerAppConsoleLogs', enabled: true },
        { category: 'ContainerAppSystemLogs', enabled: true },
      ],
    },
  };
  assert.equal(validateDiagnosticSetting(nestedJson, ws).valid, true);
  assert.equal(validateDiagnosticSetting(nestedJson, `${ws}-other`).valid, false);
  assert.equal(validateDiagnosticSetting(null, ws).valid, false);
});

test('alertBehavior fixture: rejects raw row with Properties and requires aggregated AppRoleName=fixture and Errors5xx=1', () => {
  const isFixtureMatch = (rows) =>
    Array.isArray(rows) &&
    rows.length === 1 &&
    rows[0].AppRoleName === 'fixture' &&
    Number(rows[0].Errors5xx) === 1;

  assert.equal(isFixtureMatch([{ AppRoleName: 'fixture', Properties: '{"status":503}' }]), false);
  assert.equal(isFixtureMatch([{ AppRoleName: 'fixture', Errors5xx: 1 }]), true);
});

test('deploy.sh: keeps chile_explicit_multiple_service pure and blocks promotions-svc:Multiple', async () => {
  const { readFileSync } = await import('node:fs');
  const script = readFileSync('ops/azure/container-apps/deploy.sh', 'utf8');
  assert.match(script, /\[\[ "\$service" == price-audit-svc && "\$mode" == Multiple \]\]/);
  assert.doesNotMatch(script, /promotions-svc:Multiple/);
});
