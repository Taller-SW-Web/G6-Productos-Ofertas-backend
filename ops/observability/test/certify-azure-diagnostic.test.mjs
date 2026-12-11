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

test('centralizedConsole & alertBehavior: 11 functions, strict Log Analytics validation, and real PowerShell policy', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const script = readFileSync('ops/observability/certify-azure.ps1', 'utf8');
  const policy = readFileSync('ops/observability/certification-policy.ps1', 'utf8');
  assert.match(policy, /PARTIAL_NO_CONSOLE_OUTPUT/);
  assert.match(script, /FixtureAppTraces/);
  assert.match(script, /Get-CentralizedConsoleStatus/);
  assert.match(script, /Get-AlertBehaviorStatus/);
  assert.match(script, /Get-OverallCertificationStatus/);
  assert.match(script, /ConvertFrom-LogAnalyticsResult/);
  assert.match(script, /\$requiredStatuses\s*=\s*@\(.*\$report\.checks\.centralizedConsole\.status/);

  const psCmd = `
    . ./ops/observability/certification-policy.ps1
    $fns = @(
      'Test-IngestionThresholdBytes','New-StartupEvidenceQuery','Get-RevisionContainer',
      'Test-RevisionOtelConfiguration','Test-HealthyRevision','Test-RevisionTraffic','Test-PriceAuditR16Consumer',
      'Get-CentralizedConsoleStatus','Get-AlertBehaviorStatus','Get-OverallCertificationStatus','ConvertFrom-LogAnalyticsResult'
    )
    $missingFns = @($fns | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) })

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
    $emptyArr = ConvertFrom-LogAnalyticsResult '[]'
    $tables = ConvertFrom-LogAnalyticsResult '{"tables":[{"columns":[{"name":"AppRoleName"},{"name":"Errors5xx"}],"rows":[["fixture",1]]}]}'
    $tablesZero = ConvertFrom-LogAnalyticsResult '{"tables":[{"columns":[{"name":"AppRoleName"}],"rows":[]}]}'

    $badCases = @('','null','123','{"error":"bad"}','{"partialError":"x"}','{"tables":[]}','{"tables":[{}]}','{"tables":[{"columns":[{"name":"a"}],"rows":[[1,2]]}]}','[{"error":"row"}]','[123]')
    $allBadRejected = $true
    foreach ($bc in $badCases) {
      $threw = $false
      try { ConvertFrom-LogAnalyticsResult $bc | Out-Null } catch { $threw = $true }
      if (-not $threw) { $allBadRejected = $false }
    }

    [pscustomobject]@{
      missingFns=$missingFns.Count; c9=$c9; c6=$c6; c0=$c0; cErr=$cErr;
      oPass=$oPass; oPartial=$oPartial; oFailAlert=$oFailAlert; oFailQuery=$oFailQuery;
      aDisabled=$aDisabled; aAutoRec=$aAutoRec; aPosFail=$aPosFail;
      flatApp=$flat[0].AppRoleName; emptyLen=$emptyArr.Count; tablesErr=[int]$tables[0].Errors5xx; tablesZeroLen=$tablesZero.Count;
      allBadRejected=$allBadRejected
    } | ConvertTo-Json -Compress
  `;
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8' });
  const res = JSON.parse(out.trim());
  assert.deepEqual(res, {
    missingFns: 0,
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
    emptyLen: 0,
    tablesErr: 1,
    tablesZeroLen: 0,
    allBadRejected: true,
  });
});

test('certify-azure.ps1 end-to-end integration with mocked az CLI (no real Azure)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');

  const tmp = mkdtempSync(join(tmpdir(), 'g6-cert-'));
  const reportPath = join(tmp, 'report.json');
  try {
    const psCmd = `
      function az {
        $cmd = $args -join ' '
        $global:LASTEXITCODE = 0
        if ($cmd -match 'containerapp env show') { return '{"id":"/subs/1/rg/r/env/e","properties":{"appLogsConfiguration":{"destination":"azure-monitor"}}}' }
        if ($cmd -match 'monitor diagnostic-settings list') { return '[{"name":"g6-h6-centralized-logs","properties":{"workspaceId":"/subs/1/rg/r/ws/w","logs":[{"category":"ContainerAppConsoleLogs","enabled":true},{"category":"ContainerAppSystemLogs","enabled":true}]}}]' }
        if ($cmd -match 'monitor log-analytics workspace show') { return '{"id":"/subs/1/rg/r/ws/w","customerId":"ws-123"}' }
        if ($cmd -match 'containerapp list') {
          $svcs = @('catalog-svc','taxonomy-svc','pricing-svc','inventory-svc','combos-svc','bulk-svc','price-audit-svc','promotions-svc','api-gateway')
          return ($svcs | ForEach-Object { @{ name=$_; properties=@{ latestReadyRevisionName="$_--1"; runningStatus='Running'; configuration=@{ ingress=@{ traffic=@(@{ revisionName="$_--1"; weight=100 }) } } } } } | ConvertTo-Json -Depth 6 -Compress)
        }
        if ($cmd -match 'containerapp revision list') {
          if ($cmd -match 'price-audit-svc') {
            return '[{"name":"price-audit-svc--1","properties":{"active":true,"replicas":1,"healthState":"Healthy","runningState":"Running","template":{"containers":[{"name":"price-audit-svc","image":"ghcr.io/taller-sw-web/g6-productos-ofertas-backend/price-audit-svc@sha256:abc","env":[{"name":"G6_OTEL_ENABLED","value":"true"},{"name":"G6_OTEL_EXPORTER","value":"azure"},{"name":"G6_OTEL_ENVIRONMENT","value":"azure-chile"},{"name":"G6_OTEL_SAMPLING_RATIO","value":"0.1"},{"name":"G6_SERVICE_VERSION","value":"1f5d2bb5023fafd798ea149dbac08fbd71fc9413"},{"name":"APPLICATIONINSIGHTS_CONNECTION_STRING","secretRef":"appinsights-connection-string"}]}]}}}]'
          }
          return '[{"name":"svc--1","properties":{"active":true,"replicas":1,"healthState":"Healthy","runningState":"Running"}}]'
        }
        if ($cmd -match 'containerapp revision show') {
          $n = ($args | Where-Object { $_ -match '--1$' }) | Select-Object -First 1
          $s = $n -replace '--1$',''
          return (@{ name=$n; properties=@{ active=$true; replicas=1; healthState='Healthy'; runningState='Running'; template=@{ containers=@(@{ name=$s; image="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/$s@sha256:abc"; env=@(@{name='G6_OTEL_ENABLED';value='true'},@{name='G6_OTEL_EXPORTER';value='azure'},@{name='G6_OTEL_ENVIRONMENT';value='azure-chile'},@{name='G6_OTEL_SAMPLING_RATIO';value='0.1'},@{name='G6_SERVICE_VERSION';value='1f5d2bb5023fafd798ea149dbac08fbd71fc9413'},@{name='APPLICATIONINSIGHTS_CONNECTION_STRING';secretRef='appinsights-connection-string'}) }) } } } | ConvertTo-Json -Depth 8 -Compress)
        }
        if ($cmd -match 'monitor scheduled-query show') {
          if ($cmd -match 'ALT-H6-03') { return '{"name":"ALT-H6-03","enabled":true,"criteria":{"allOf":[{"dimensions":[{"name":"_BilledSize"}],"threshold":500000000}]}}' }
          return '{"name":"ALT-H6-01","enabled":true,"autoMitigate":true}'
        }
        if ($cmd -match 'monitor metrics alert show') {
          return '{"name":"ALT-H6-02","enabled":true,"scopes":["/subs/1/rg/r/sb/ns"]}'
        }
        if ($cmd -match 'servicebus namespace show') { return '{"id":"/subs/1/rg/r/sb/ns"}' }
        if ($cmd -match 'resource list') { return '[{"type":"Microsoft.Insights/workbooks","name":"3249dd56-6c4d-5278-b40a-b8806142c7c1"}]' }
        if ($cmd -match 'monitor log-analytics query') {
          if ($cmd -match 'FixtureAppTraces') { return '[{"AppRoleName":"fixture","Errors5xx":"1"}]' }
          if ($cmd -match 'G6_OTEL_STARTED') {
            $svcs = @('catalog-svc','taxonomy-svc','pricing-svc','inventory-svc','combos-svc','bulk-svc','price-audit-svc','promotions-svc','api-gateway')
            return ($svcs | ForEach-Object { @{ AppRoleName=$_; AppVersion='1f5d2bb5023fafd798ea149dbac08fbd71fc9413'; Revision="$_--1"; Records=1 } } | ConvertTo-Json -Compress)
          }
          if ($cmd -match 'ContainerAppConsoleLogs') {
            $svcs = @('catalog-svc','taxonomy-svc','pricing-svc','inventory-svc','combos-svc','bulk-svc')
            return ($svcs | ForEach-Object { @{ ContainerAppName=$_; Records=5 } } | ConvertTo-Json -Compress)
          }
          return '[]'
        }
        return '{}'
      }
      & ./ops/observability/certify-azure.ps1 -Sha '1f5d2bb5023fafd798ea149dbac08fbd71fc9413' -ResourceGroup 'rg-g6-aca-chile' -Workspace 'law-g6-apim-chile' -EnvironmentName 'env-g6-phase1-chile' -ReportPath '${reportPath.replace(/\\/g, '\\\\')}'
    `;
    execFileSync('pwsh', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8' });
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.checks.centralizedConsole.status, 'PARTIAL_NO_CONSOLE_OUTPUT');
    assert.deepEqual(report.checks.centralizedConsole.missingServices, ['price-audit-svc', 'promotions-svc', 'api-gateway']);
    assert.equal(report.checks.alertBehavior.status, 'PASS_CONFIGURATION_ONLY');
    assert.equal(report.checks.alertBehavior.fixtureDetects5xx, true);
    assert.equal(report.checks.otelStartupEvidence.status, 'PASS');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
