Set-StrictMode -Version Latest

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
  $parsed = $RawJson | ConvertFrom-Json -ErrorAction Stop
  if ($parsed -is [System.Array] -or $RawJson.TrimStart().StartsWith('[')) { return @($parsed) }
  if ($null -ne $parsed.PSObject.Properties['tables']) {
    $table = @($parsed.tables)[0]
    if ($null -eq $table) { return @() }
    $cols = @($table.columns | ForEach-Object { $_.name })
    $rows = @()
    foreach ($r in @($table.rows)) {
      $obj = [ordered]@{}
      for ($i = 0; $i -lt $cols.Count; $i++) { $obj[$cols[$i]] = $r[$i] }
      $rows += [pscustomobject]$obj
    }
    return @($rows)
  }
  throw 'Malformed Log Analytics response'
}
