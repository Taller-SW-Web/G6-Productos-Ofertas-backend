function Test-IngestionThresholdBytes {
  param(
    [Parameter(Mandatory=$true)][long]$ObservedBytes,
    [Parameter(Mandatory=$true)][long]$ExpectedBytes
  )
  return $ObservedBytes -eq $ExpectedBytes
}

function New-StartupEvidenceQuery {
  param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$Sha,
    [Parameter(Mandatory=$true)][string[]]$Services,
    [Parameter(Mandatory=$true)][ValidateRange(1,30)][int]$LookbackDays
  )
  $serviceList = ($Services | ForEach-Object { "'$_'" }) -join ','
  return "AppTraces | where TimeGenerated > ago(${LookbackDays}d) | where Message == 'G6_OTEL_STARTED' | where tostring(Properties.version) == '$Sha' | where AppRoleName in ($serviceList) | extend Revision=tostring(Properties.revision) | summarize Starts=count(), LastSeen=max(TimeGenerated) by AppRoleName, Revision"
}

function Get-RevisionContainer {
  param([Parameter(Mandatory=$true)]$Revision, [Parameter(Mandatory=$true)][string]$Service)
  $containers = @($Revision.properties.template.containers | Where-Object { $_.name -eq $Service })
  if ($containers.Count -ne 1) { return $null }
  return $containers[0]
}

function Test-RevisionOtelConfiguration {
  param(
    [Parameter(Mandatory=$true)]$Revision,
    [Parameter(Mandatory=$true)]$App,
    [Parameter(Mandatory=$true)][string]$Service,
    [Parameter(Mandatory=$true)][string]$Sha,
    [Parameter(Mandatory=$true)][string]$SamplingRatio,
    [string]$SecretName = 'appinsights-connection-string'
  )
  $container = Get-RevisionContainer -Revision $Revision -Service $Service
  if ($null -eq $container) { return $false }
  if ($container.image -notmatch "^ghcr\.io/taller-sw-web/g6-productos-ofertas-backend/$([regex]::Escape($Service))@sha256:[0-9a-f]{64}$") { return $false }
  $env = @{}
  foreach ($item in @($container.env)) { if ($item.name) { $env[$item.name] = $item } }
  $expected = @{
    G6_OTEL_ENABLED = 'true'
    G6_OTEL_EXPORTER = 'azure'
    G6_OTEL_ENVIRONMENT = 'azure-chile'
    G6_SERVICE_VERSION = $Sha
    G6_OTEL_SAMPLING_RATIO = $SamplingRatio
  }
  foreach ($name in $expected.Keys) {
    if (-not $env.ContainsKey($name) -or $env[$name].value -cne $expected[$name]) { return $false }
  }
  if (-not $env.ContainsKey('APPLICATIONINSIGHTS_CONNECTION_STRING') -or
      $env.APPLICATIONINSIGHTS_CONNECTION_STRING.secretRef -cne $SecretName -or
      $env.APPLICATIONINSIGHTS_CONNECTION_STRING.value) { return $false }
  $secretNames = @($App.properties.configuration.secrets | ForEach-Object { $_.name })
  if ($SecretName -notin $secretNames) { return $false }
  return $true
}

function Test-HealthyRevision {
  param([Parameter(Mandatory=$true)]$Revision)
  return (
    $Revision.properties.active -eq $true -and
    $Revision.properties.healthState -eq 'Healthy' -and
    $Revision.properties.runningState -in @('Running','RunningAtMaxScale') -and
    $Revision.properties.provisioningState -eq 'Provisioned' -and
    [int]$Revision.properties.replicas -gt 0
  )
}

function Test-RevisionTraffic {
  param([Parameter(Mandatory=$true)]$App, [Parameter(Mandatory=$true)][string]$RevisionName)
  $targets = @($App.properties.configuration.ingress.traffic)
  if ($targets.Count -eq 0) { return $false }
  $served = @($targets | Where-Object {
    ($_.revisionName -eq $RevisionName) -or ($_.latestRevision -eq $true -and $App.properties.latestRevisionName -eq $RevisionName)
  })
  return ($served.Count -eq 1 -and [int]$served[0].weight -eq 100 -and (@($targets | Measure-Object -Property weight -Sum).Sum -eq 100))
}

function Test-PriceAuditR16Consumer {
  param([Parameter(Mandatory=$true)]$Revision)
  $container = Get-RevisionContainer -Revision $Revision -Service 'price-audit-svc'
  if ($null -eq $container) { return $false }
  $env = @{}
  foreach ($item in @($container.env)) { if ($item.name) { $env[$item.name] = $item.value } }
  return (
    $env.MESSAGING_PROVIDER -eq 'AZURE_SERVICE_BUS' -and
    $env.G6_SERVICE_BUS_PILOT_ENABLED -eq 'true' -and
    $env.G6_SERVICE_BUS_PRODUCTION_ENABLED -eq 'true' -and
    $env.SERVICE_BUS_NAMESPACE_FQDN -match '^[a-z][a-z0-9-]{4,48}[a-z0-9]\.servicebus\.windows\.net$'
  )
}

function Get-CentralizedConsoleStatus {
  param(
    [string[]]$ExpectedServices,
    [string[]]$ObservedServices,
    [bool]$QueryFailed = $false
  )
  if ($QueryFailed) { return 'FAIL' }
  $missing = @($ExpectedServices | Where-Object { $_ -notin $ObservedServices })
  if ($missing.Count -eq 0) { return 'PASS' }
  return 'PARTIAL_NO_CONSOLE_OUTPUT'
}

function Get-AlertBehaviorStatus {
  param(
    [bool]$FixtureDetects5xx,
    [bool]$AlertEnabled,
    [bool]$SuppressionConfigured,
    [bool]$AutoRecoveryConfigured
  )
  if ($FixtureDetects5xx -and $AlertEnabled -and ($SuppressionConfigured -or $AutoRecoveryConfigured)) {
    return 'PASS_CONFIGURATION_ONLY'
  }
  return 'FAIL'
}

function Get-OverallCertificationStatus {
  param(
    [string[]]$RequiredStatuses,
    [string[]]$OptionalStatuses = @()
  )
  $hardFailures = @($RequiredStatuses | Where-Object { $_ -eq 'FAIL' })
  if ($hardFailures.Count -gt 0) { return 'FAIL' }
  $partialChecks = @($RequiredStatuses | Where-Object { $_ -notin @('PASS','PASS_CONFIGURATION_ONLY') }) +
                   @($OptionalStatuses | Where-Object { $_ -notin @('PASS','PASS_CONFIGURATION_ONLY','NOT_TESTED','PARTIAL_NO_RECENT_ACTIVITY') })
  if ($partialChecks.Count -gt 0) { return 'PARTIAL' }
  return 'PASS'
}

function ConvertFrom-LogAnalyticsResult {
  param([string]$RawJson)
  if ([string]::IsNullOrWhiteSpace($RawJson)) {
    throw 'Empty Log Analytics response'
  }
  $trimmed = $RawJson.Trim()
  if ($trimmed -eq 'null') {
    throw 'Null Log Analytics response'
  }
  $parsed = $trimmed | ConvertFrom-Json -ErrorAction Stop
  if ($trimmed.StartsWith('[')) {
    $arr = @($parsed)
    foreach ($item in $arr) {
      if ($null -eq $item -or $item -is [string] -or $item -is [ValueType] -or $item -is [System.Array]) {
        throw 'Invalid row element in Log Analytics array'
      }
      if (@($item.PSObject.Properties).Count -eq 0) {
        throw 'Empty object in Log Analytics array'
      }
      if ($null -ne $item.PSObject.Properties['error'] -or $null -ne $item.PSObject.Properties['Error']) {
        throw 'Error object in Log Analytics array'
      }
    }
    return $arr
  }
  if ($parsed -is [PSCustomObject]) {
    if ($null -ne $parsed.PSObject.Properties['error'] -or $null -ne $parsed.PSObject.Properties['Error']) {
      throw 'Log Analytics error response'
    }
    if ($null -ne $parsed.PSObject.Properties['partialError'] -or $null -ne $parsed.PSObject.Properties['partialErrors']) {
      throw 'Log Analytics partial error response'
    }
    $tablesProp = $parsed.PSObject.Properties['tables']
    if ($null -eq $tablesProp) {
      throw 'Malformed Log Analytics response: missing tables'
    }
    $tables = @($tablesProp.Value)
    if ($tables.Count -eq 0) {
      throw 'Malformed Log Analytics response: empty tables'
    }
    $table = $tables[0]
    if ($null -eq $table -or $null -eq $table.PSObject.Properties['columns'] -or $null -eq $table.PSObject.Properties['rows']) {
      throw 'Malformed Log Analytics table structure'
    }
    $cols = @($table.columns | ForEach-Object { $_.name })
    if ($cols.Count -eq 0 -or ($cols | Where-Object { [string]::IsNullOrWhiteSpace($_) }).Count -gt 0) {
      throw 'Malformed Log Analytics table columns'
    }
    $rows = @()
    foreach ($r in @($table.rows)) {
      $rowArr = @($r)
      if ($rowArr.Count -ne $cols.Count) {
        throw 'Log Analytics row column count mismatch'
      }
      $obj = [ordered]@{}
      for ($i = 0; $i -lt $cols.Count; $i++) {
        $obj[$cols[$i]] = $rowArr[$i]
      }
      $rows += [pscustomobject]$obj
    }
    return @($rows)
  }
  throw 'Unsupported Log Analytics response type'
}

function Test-LogAnalyticsRowSchema {
  param(
    [object[]]$Rows,
    [string[]]$RequiredColumns,
    [string]$Context = 'LogAnalytics'
  )
  foreach ($row in $Rows) {
    if ($null -eq $row -or $row -is [string] -or $row -is [ValueType] -or $row -is [System.Array]) {
      throw "Malformed $Context row: expected object"
    }
    $propNames = @($row.PSObject.Properties | ForEach-Object { $_.Name })
    if ($propNames.Count -eq 0) {
      throw "Malformed $Context row: empty object"
    }
    foreach ($col in $RequiredColumns) {
      if ($col -notin $propNames) {
        throw "Malformed $Context row: missing required column $col"
      }
    }
  }
}
