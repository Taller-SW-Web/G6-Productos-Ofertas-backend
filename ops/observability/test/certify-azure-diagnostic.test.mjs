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
