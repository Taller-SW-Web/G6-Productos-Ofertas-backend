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
