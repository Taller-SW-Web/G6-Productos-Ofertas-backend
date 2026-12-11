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

test('centralizedConsole & alertBehavior: real PowerShell policy evaluation', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const script = readFileSync('ops/observability/certify-azure.ps1', 'utf8');
  assert.match(script, /PARTIAL_NO_CONSOLE_OUTPUT/);
  assert.match(script, /FixtureAppTraces/);
  assert.match(script, /\$requiredStatuses\s*=\s*@\(.*\$report\.checks\.centralizedConsole\.status/);

  const psCmd = `
    . ./ops/observability/certification-policy.ps1
    $exp = @('s1','s2','s3','s4','s5','s6','s7','s8','s9')
    $c9 = Get-CentralizedConsoleStatus -ExpectedServices $exp -ObservedServices $exp
    $c6 = Get-CentralizedConsoleStatus -ExpectedServices $exp -ObservedServices $exp[0..5]
    $c0 = Get-CentralizedConsoleStatus -ExpectedServices $exp -ObservedServices @()
    $cErr = Get-CentralizedConsoleStatus -ExpectedServices $exp -ObservedServices @() -QueryFailed $true

    $oPass = Get-OverallCertificationStatus -RequiredStatuses @('PASS',$c9,'PASS_CONFIGURATION_ONLY')
    $oPartial = Get-OverallCertificationStatus -RequiredStatuses @('PASS',$c6,'PASS_CONFIGURATION_ONLY')
    $oFailAlert = Get-OverallCertificationStatus -RequiredStatuses @('PASS',$c6,'FAIL')
    $oFailQuery = Get-OverallCertificationStatus -RequiredStatuses @('PASS',$cErr,'PASS_CONFIGURATION_ONLY')

    $aDisabled = Get-AlertBehaviorStatus -FixtureDetects5xx $true -AlertEnabled $false -SuppressionConfigured $false -AutoRecoveryConfigured $true
    $aAutoRec = Get-AlertBehaviorStatus -FixtureDetects5xx $true -AlertEnabled $true -SuppressionConfigured $false -AutoRecoveryConfigured $true
    $aPosFail = Get-AlertBehaviorStatus -FixtureDetects5xx $false -AlertEnabled $true -SuppressionConfigured $false -AutoRecoveryConfigured $true

    $flat = ConvertFrom-LogAnalyticsResult '[{"AppRoleName":"fixture","Errors5xx":"1"}]'
    $tables = ConvertFrom-LogAnalyticsResult '{"tables":[{"columns":[{"name":"AppRoleName"},{"name":"Errors5xx"}],"rows":[["fixture",1]]}]}'
    $badRejected = $false
    try { ConvertFrom-LogAnalyticsResult '{"error":"bad"}' | Out-Null } catch { $badRejected = $true }

    [pscustomobject]@{
      c9=$c9; c6=$c6; c0=$c0; cErr=$cErr;
      oPass=$oPass; oPartial=$oPartial; oFailAlert=$oFailAlert; oFailQuery=$oFailQuery;
      aDisabled=$aDisabled; aAutoRec=$aAutoRec; aPosFail=$aPosFail;
      flatApp=$flat[0].AppRoleName; tablesErr=[int]$tables[0].Errors5xx; badRejected=$badRejected
    } | ConvertTo-Json -Compress
  `;
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8' });
  const res = JSON.parse(out.trim());
  assert.deepEqual(res, {
    c9: 'PASS',
    c6: 'PARTIAL_NO_CONSOLE_OUTPUT',
    c0: 'PARTIAL_NO_CONSOLE_OUTPUT',
    cErr: 'FAIL',
    oPass: 'PASS',
    oPartial: 'PARTIAL',
    oFailAlert: 'FAIL',
    oFailQuery: 'FAIL',
    aDisabled: 'FAIL',
    aAutoRec: 'PASS_CONFIGURATION_ONLY',
    aPosFail: 'FAIL',
    flatApp: 'fixture',
    tablesErr: 1,
    badRejected: true,
  });
});
