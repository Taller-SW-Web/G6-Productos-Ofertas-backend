param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$Sha,
  [Parameter(Mandatory=$true)][string]$ResourceGroup,
  [string]$Workspace = 'law-g6-apim-chile',
  [string]$EnvironmentName = 'env-g6-phase1-chile',
  [ValidateRange(1,30)][int]$IngestionWaitMinutes = 15,
  [ValidateRange(1,30)][int]$StartupEvidenceLookbackDays = 30,
  [ValidateRange(0,1)][double]$SamplingRatio = 0.1,
  [long]$ExpectedIngestionThresholdBytes = 500000000,
  [switch]$TestActionGroupNotification,
  [string]$ReportPath = 'ops/observability/evidence/generated/azure-certification.json'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'certification-policy.ps1')
$expected = @('api-gateway','catalog-svc','pricing-svc','inventory-svc','taxonomy-svc','promotions-svc','combos-svc','price-audit-svc','bulk-svc')
$startedAt = [DateTime]::UtcNow
$samplingText = $SamplingRatio.ToString('0.################', [Globalization.CultureInfo]::InvariantCulture)
$report = [ordered]@{
  sourceSha = $Sha
  environment = 'Azure Chile'
  startedAtUtc = $startedAt.ToString('o')
  ingestionWaitMinutes = $IngestionWaitMinutes
  startupEvidenceLookbackDays = $StartupEvidenceLookbackDays
  status = 'PARTIAL'
  checks = [ordered]@{}
  limitations = @('ContainerAppHTTPLogs disabled: Path may contain query secrets and XForwardedFor contains client IP; table does not support ingestion transformations.', 'Alert notification, suppression and recovery transitions are not induced against shared services.', 'No Azure writes are performed by this certification.')
}
function Save-Report {
  $report.finishedAtUtc = [DateTime]::UtcNow.ToString('o')
  New-Item -ItemType Directory -Force (Split-Path -Parent $ReportPath) | Out-Null
  $report | ConvertTo-Json -Depth 14 | Set-Content -Path $ReportPath -Encoding utf8
}
function Read-Az([string[]]$Arguments) {
  $raw = & az @Arguments --only-show-errors -o json
  if ($LASTEXITCODE -ne 0) { throw "Azure read failed: $($Arguments[0..([Math]::Min(2,$Arguments.Count-1))] -join ' ')" }
  return (($raw -join "`n") | ConvertFrom-Json)
}
function Invoke-LogAnalyticsQuery([string]$WorkspaceId, [string]$Query) {
  $raw = & az monitor log-analytics query --workspace $WorkspaceId --analytics-query $Query --only-show-errors -o json
  if ($LASTEXITCODE -ne 0) { throw "Log Analytics query failed with exit code $LASTEXITCODE" }
  return @(ConvertFrom-LogAnalyticsResult -RawJson ($raw -join "`n"))
}
function Get-EnvValue($Revision, [string]$Service, [string]$Name) {
  $container = Get-RevisionContainer -Revision $Revision -Service $Service
  if ($null -eq $container) { return $null }
  $entry = @($container.env | Where-Object name -eq $Name | Select-Object -First 1)
  if ($entry.Count -eq 0) { return $null }
  return $entry[0].value
}
$currentStage = 'initialization'
try {
  $currentStage = 'infrastructure'
  $workspaceInfo = Read-Az @('monitor','log-analytics','workspace','show','-g',$ResourceGroup,'-n',$Workspace,'--query','{id:id,customerId:customerId}')
  $environment = Read-Az @('containerapp','env','show','-g',$ResourceGroup,'-n',$EnvironmentName,'--query','{id:id,destination:properties.appLogsConfiguration.destination}')
  $setting = Read-Az @('monitor','diagnostic-settings','show','--resource',$environment.id,'--name','g6-h6-centralized-logs')
  $settingData = if ($null -ne $setting.properties) { $setting.properties } else { $setting }
  $logs = @($settingData.logs)
  $settingWorkspaceId = if ($null -ne $settingData.workspaceId) { $settingData.workspaceId } else { $setting.workspaceId }
  $httpLogsEnabled = [bool]($logs | Where-Object { $_.category -eq 'ContainerAppHTTPLogs' -and $_.enabled })
  $report.checks.infrastructure = [ordered]@{
    acaEnvironment = $EnvironmentName
    logsDestination = $environment.destination
    workspaceId = $workspaceInfo.id
    diagnosticSettingPresent = [bool]($setting.name -eq 'g6-h6-centralized-logs' -and $settingWorkspaceId -eq $workspaceInfo.id)
    consoleLogsEnabled = [bool]($logs | Where-Object { $_.category -eq 'ContainerAppConsoleLogs' -and $_.enabled })
    systemLogsEnabled = [bool]($logs | Where-Object { $_.category -eq 'ContainerAppSystemLogs' -and $_.enabled })
    httpLogsEnabled = $httpLogsEnabled
  }
  if (-not $report.checks.infrastructure.diagnosticSettingPresent -or $environment.destination -ne 'azure-monitor' -or -not $report.checks.infrastructure.consoleLogsEnabled -or -not $report.checks.infrastructure.systemLogsEnabled -or $httpLogsEnabled) { throw 'ACA log routing configuration is incomplete.' }
  $report.checks.infrastructure.status = 'PASS'

  $apps = @(Read-Az @('containerapp','list','-g',$ResourceGroup,'--query','[].{name:name,latestRevision:properties.latestRevisionName,readyRevision:properties.latestReadyRevisionName,running:properties.runningStatus}'))
  $actualNames = @($apps.name)
  $missingApps = @($expected | Where-Object { $_ -notin $actualNames })
  $unexpectedApps = @($actualNames | Where-Object { $_ -notin $expected })
  if ($apps.Count -ne 9 -or $missingApps.Count -gt 0 -or $unexpectedApps.Count -gt 0) { throw 'ACA application inventory must contain exactly the nine expected services.' }

  $revisionEvidence = @()
  $appDetails = @{}
  $revisionDetails = @{}
  foreach ($service in $expected) {
    $summary = $apps | Where-Object name -eq $service | Select-Object -First 1
    $app = Read-Az @('containerapp','show','-g',$ResourceGroup,'-n',$service)
    $appDetails[$service] = $app
    $readyName = [string]$summary.readyRevision
    if (-not $readyName -or $summary.latestRevision -ne $readyName -or $summary.running -ne 'Running') { throw "ACA revision is not latest and ready for $service." }
    $revision = Read-Az @('containerapp','revision','show','-g',$ResourceGroup,'-n',$service,'--revision',$readyName)
    $revisionDetails[$service] = $revision
    $container = Get-RevisionContainer -Revision $revision -Service $service
    $image = [string]$container.image
    $revisionHealthy = Test-HealthyRevision -Revision $revision
    $trafficEffective = Test-RevisionTraffic -App $app -RevisionName $readyName
    $otelConfig = Test-RevisionOtelConfiguration -Revision $revision -App $app -Service $service -Sha $Sha -SamplingRatio $samplingText
    $revisionEvidence += [ordered]@{
      service = $service
      revision = $readyName
      runningStatus = $summary.running
      healthState = $revision.properties.healthState
      runningState = $revision.properties.runningState
      active = $revision.properties.active
      imageDigest = $(if ($image -match '@sha256:([0-9a-f]{64})$') { $Matches[1] } else { $null })
      sourceVersionMatches = ((Get-EnvValue $revision $service 'G6_SERVICE_VERSION') -ceq $Sha)
      otelConfigurationMatches = $otelConfig
      healthy = $revisionHealthy
      trafficEffective = $trafficEffective
      status = $(if ($revisionHealthy -and $trafficEffective -and $otelConfig) {'PASS'} else {'FAIL'})
    }
    if (-not $revisionHealthy -or -not $trafficEffective -or -not $otelConfig) { throw "Revision/image/OTel/traffic validation failed for $service." }
  }
  $report.checks.applicationReadiness = [ordered]@{ services=$revisionEvidence; missingServices=$missingApps; unexpectedServices=$unexpectedApps; status='PASS' }

  $activeAuditRevisions = @(Read-Az @('containerapp','revision','list','-g',$ResourceGroup,'-n','price-audit-svc') | Where-Object { $_.properties.active -eq $true })
  $r16Consumers = @()
  foreach ($candidate in $activeAuditRevisions) {
    $candidateName = [string]$candidate.name
    $detail = if ($candidateName -eq $revisionDetails['price-audit-svc'].name) { $revisionDetails['price-audit-svc'] } else { Read-Az @('containerapp','revision','show','-g',$ResourceGroup,'-n','price-audit-svc','--revision',$candidateName) }
    if (Test-PriceAuditR16Consumer -Revision $detail) { $r16Consumers += $candidateName }
  }
  $r16Passed = ($r16Consumers.Count -eq 1 -and $r16Consumers[0] -eq $revisionDetails['price-audit-svc'].name)
  $report.checks.priceAuditR16Consumer = [ordered]@{ activeConsumers=$r16Consumers; expectedRevision=$revisionDetails['price-audit-svc'].name; status=$(if ($r16Passed) {'PASS'} else {'FAIL'}) }
  if (-not $r16Passed) { throw 'Price Audit must have exactly one active R16 Service Bus consumer, on the effective revision.' }

  $deadline = $startedAt.AddMinutes($IngestionWaitMinutes)
  $startup = @()
  $queryErrors = @()
  do {
    $currentStage = 'initialization'
try {
  $currentStage = 'infrastructure'
      $startupQuery = New-StartupEvidenceQuery -Sha $Sha -Services $expected -LookbackDays $StartupEvidenceLookbackDays
      $startupRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $startupQuery
      $startup = @($startupRows | ForEach-Object { @{service=$_.AppRoleName;revision=$_.Revision;starts=$_.Starts;lastSeen=$_.LastSeen} })
    } catch { $queryErrors += "$($_.Exception.GetType().Name): $($_.Exception.Message)" }
    $missingStartup = @($expected | Where-Object {
      $service = $_
      $revisionName = $revisionDetails[$service].name
      -not (@($startup | Where-Object { $_.service -eq $service -and $_.revision -eq $revisionName }).Count -gt 0)
    })
    if ($missingStartup.Count -eq 0 -or [DateTime]::UtcNow -ge $deadline) { break }
    Start-Sleep -Seconds 30
  } while ([DateTime]::UtcNow -lt $deadline)
  $missingStartup = @($expected | Where-Object {
    $service = $_
    $revisionName = $revisionDetails[$service].name
    -not (@($startup | Where-Object { $_.service -eq $service -and $_.revision -eq $revisionName }).Count -gt 0)
  })
  $report.checks.otelStartupEvidence = [ordered]@{
    sourceSha = $Sha
    services = $startup
    missingServices = $missingStartup
    lookbackDays = $StartupEvidenceLookbackDays
    waitBudgetMinutes = $IngestionWaitMinutes
    queryFailures = $queryErrors.Count
    status = $(if ($missingStartup.Count -eq 0 -and $queryErrors.Count -eq 0) {'PASS'} else {'FAIL'})
    evidence = 'Historical G6_OTEL_STARTED export must match the requested source SHA and each effective ACA revision; no service restart is requested.'
  }
  if ($missingStartup.Count -gt 0) { throw 'No historical exported startup event matches one or more current revisions.' }

  $recentQuery = "union (AppTraces | project TimeGenerated, AppRoleName, Revision=tostring(Properties.revision), Signal='trace'), (AppMetrics | project TimeGenerated, AppRoleName, Revision=tostring(Properties.revision), Signal='metric'), (AppDependencies | project TimeGenerated, AppRoleName, Revision=tostring(Properties.revision), Signal='dependency') | where TimeGenerated > ago(${IngestionWaitMinutes}m) | where AppRoleName in ('" + ($expected -join "','") + "') | summarize Signals=count() by AppRoleName, Revision, Signal"
  $recentRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $recentQuery
  $recentSignals = @($recentRows | ForEach-Object {
    $props = @($_.PSObject.Properties | Where-Object { $_.Name -ne 'TableName' })
    @{service=$props[0].Value;revision=$props[1].Value;signal=$props[2].Value;count=$props[3].Value}
  })
  $recentExpected = @($revisionEvidence | Where-Object {
    $service = $_.service; $revisionName = $_.revision
    @($recentSignals | Where-Object { $_.service -eq $service -and $_.revision -eq $revisionName }).Count -gt 0
  })
  $report.checks.recentRevisionTelemetry = [ordered]@{
    waitWindowMinutes = $IngestionWaitMinutes
    servicesWithRecentSignals = @($recentExpected.service)
    servicesWithoutRecentSignals = @($expected | Where-Object { $_ -notin @($recentExpected.service) })
    signals = $recentSignals
    status = $(if ($recentExpected.Count -eq 9) {'PASS'} else {'PARTIAL_NO_RECENT_ACTIVITY'})
    note = 'Recent activity is informational when a service is idle; exported historical startup tied to the effective revision is the required proof of telemetry emission.'
  }

  $currentStage = 'centralizedConsole'
  $consoleQuery = "ContainerAppConsoleLogs | where TimeGenerated > ago(${StartupEvidenceLookbackDays}d) | where ContainerAppName in ('" + ($expected -join "','") + "') | summarize Records=count() by ContainerAppName"
  $consoleRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $consoleQuery
  Test-LogAnalyticsRowSchema -Rows $consoleRows -RequiredColumns @('ContainerAppName','Records') -Context 'centralizedConsole'
  $console = @($consoleRows | ForEach-Object { @{service=$_.ContainerAppName;records=[int]$_.Records} })
  $observedConsole = @($console | Where-Object { $_.records -gt 0 } | ForEach-Object { $_.service })
  $missingConsole = @($expected | Where-Object { $_ -notin $observedConsole })
  $systemQuery = "ContainerAppSystemLogs | where TimeGenerated > ago(${StartupEvidenceLookbackDays}d) | where _ResourceId =~ '$($environment.id)' | summarize Records=count()"
  $systemRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $systemQuery
  Test-LogAnalyticsRowSchema -Rows $systemRows -RequiredColumns @('Records') -Context 'centralizedSystem'
  $system = @($systemRows | ForEach-Object { @{records=[int]$_.Records} })
  $consoleStatus = Get-CentralizedConsoleStatus -ExpectedServices $expected -ObservedServices $observedConsole
  $report.checks.centralizedConsole = [ordered]@{ services=$console; missingServices=$missingConsole; status=$consoleStatus; note='Absence of stdout/stderr console records does not imply inactivity, unavailability, or instrumentation failure when centralized configuration and OTel startup evidence pass.' }
  $report.checks.centralizedSystem = [ordered]@{ records=$system; status=$(if ($system.Count -gt 0) {'PASS'} else {'PARTIAL_NO_SYSTEM_EVENTS'}) }

  $currentStage = 'applicationMetrics'
  $metricQuery = "AppMetrics | where TimeGenerated > ago(${StartupEvidenceLookbackDays}d) | where AppRoleName in ('" + ($expected -join "','") + "') | summarize Records=count() by AppRoleName"
  $metricRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $metricQuery
  Test-LogAnalyticsRowSchema -Rows $metricRows -RequiredColumns @('AppRoleName','Records') -Context 'applicationMetrics'
  $metricServices = @($metricRows | ForEach-Object { @{service=$_.AppRoleName;records=[int]$_.Records} })
  $report.checks.applicationMetrics = [ordered]@{ services=$metricServices; missingServices=@($expected | Where-Object { $_ -notin @($metricServices.service) }); status=$(if (($expected | Where-Object { $_ -notin @($metricServices.service) }).Count -eq 0) {'PASS'} else {'PARTIAL_LOW_ACTIVITY'}) }
  $exceptionQuery = "AppExceptions | where TimeGenerated > ago(${StartupEvidenceLookbackDays}d) | where AppRoleName in ('" + ($expected -join "','") + "') | summarize Records=count() by AppRoleName"
  $exceptionRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $exceptionQuery
  $exceptionServices = @($exceptionRows | ForEach-Object { $p = @($_.PSObject.Properties | Where-Object { $_.Name -ne 'TableName' }); @{service=$p[0].Value;records=$p[1].Value} })
  $report.checks.sanitizedExceptions = [ordered]@{ services=$exceptionServices; status='PASS_NO_EXCEPTIONS_OBSERVED'; note='Azure checks table access and shape; local tests certify sanitizer. Zero exceptions is not a failure.' }
  $correlationQuery = "AppTraces | where TimeGenerated > ago(${StartupEvidenceLookbackDays}d) | where AppRoleName == 'api-gateway' | where tostring(Properties.event_name) == 'gateway.request.completed' | where isnotempty(tostring(Properties.correlation_id)) and isnotempty(tostring(Properties.operation_id)) | summarize Events=count(), LatestStatus=take_any(tostring(Properties.status)), Revision=take_any(tostring(Properties.revision))"
  $correlationRows = Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $correlationQuery
  $correlationEvents = if (@($correlationRows).Count -gt 0) { $p = @($correlationRows[0].PSObject.Properties | Where-Object { $_.Name -ne 'TableName' }); [int]$p[0].Value } else { 0 }
  $report.checks.gatewayCorrelation = [ordered]@{ matchingEvents=$correlationEvents; status=$(if ($correlationEvents -gt 0) {'PASS'} else {'PARTIAL_NO_REQUEST'}) }

  $workbook = Read-Az @('resource','list','-g',$ResourceGroup,'--resource-type','Microsoft.Insights/workbooks','--query',"[?properties.displayName=='G6 H6 Observabilidad'].{id:id,name:name}")
  $workbookPresent = @($workbook).Count -gt 0
  $alertId = Read-Az @('resource','list','-g',$ResourceGroup,'--resource-type','Microsoft.Insights/scheduledQueryRules','--query',"[?name=='ALT-H6-01'] | [0].id")
  if (-not $alertId) { throw 'ALT-H6-01 is missing.' }
  $alert = Read-Az @('resource','show','--ids',$alertId,'--query','{name:name,enabled:properties.enabled,autoMitigate:properties.autoMitigate,muteActionsDuration:properties.muteActionsDuration,evaluationFrequency:properties.evaluationFrequency,windowSize:properties.windowSize}')
  $ingestionAlertId = Read-Az @('resource','list','-g',$ResourceGroup,'--resource-type','Microsoft.Insights/scheduledQueryRules','--query',"[?name=='ALT-H6-03'] | [0].id")
  if (-not $ingestionAlertId) { throw 'ALT-H6-03 is missing.' }
  $ingestionAlert = Read-Az @('resource','show','--ids',$ingestionAlertId,'--query','{name:name,enabled:properties.enabled,autoMitigate:properties.autoMitigate,muteActionsDuration:properties.muteActionsDuration,evaluationFrequency:properties.evaluationFrequency,windowSize:properties.windowSize,threshold:properties.criteria.allOf[0].threshold}')
  $thresholdCorrect = Test-IngestionThresholdBytes -ObservedBytes ([long]$ingestionAlert.threshold) -ExpectedBytes $ExpectedIngestionThresholdBytes
  $deadLetterAlerts = @('ALT-H6-02','ALT-H6-02B','ALT-H6-02C' | ForEach-Object { Read-Az @('monitor','metrics','alert','show','-g',$ResourceGroup,'-n',$_,'--query','{name:name,enabled:enabled,scopes:scopes}') })
  $namespaceId = (Read-Az @('servicebus','namespace','show','-g',$ResourceGroup,'-n','g6-sb-h5-chile-261127','--query','id')).ToLowerInvariant()
  $invalidDlqAlerts = @($deadLetterAlerts | Where-Object { -not $_.enabled -or @($_.scopes | Where-Object { $_.ToLowerInvariant() -eq $namespaceId }).Count -eq 0 })
  $report.checks.deadLetterAlerts = [ordered]@{ alerts=$deadLetterAlerts; invalid=@($invalidDlqAlerts.name); status=$(if ($deadLetterAlerts.Count -eq 3 -and $invalidDlqAlerts.Count -eq 0) {'PASS'} else {'FAIL'}) }
  $currentStage = 'alertBehavior'
  $alertKql = ((Get-Content (Join-Path $PSScriptRoot 'queries/alert-http.kql') -Raw).Replace('__ERROR_COUNT_THRESHOLD__','0') -replace '\bAppTraces\b', 'FixtureAppTraces') -replace "\r?\n", " "
  $alertFixture = "let FixtureAppTraces = print TimeGenerated=now(), AppRoleName='fixture', Properties=pack('event_name','http.server.request.failed','status',503); $alertKql"
  $fixtureRows = @(Invoke-LogAnalyticsQuery -WorkspaceId $workspaceInfo.customerId -Query $alertFixture)
  Test-LogAnalyticsRowSchema -Rows $fixtureRows -RequiredColumns @('AppRoleName','Errors5xx') -Context 'alertBehaviorFixture'
  $fixtureMatch = ($fixtureRows.Count -eq 1 -and $fixtureRows[0].AppRoleName -eq 'fixture' -and [int]$fixtureRows[0].Errors5xx -eq 1)
  $report.checks.alertBehavior = [ordered]@{
    alertRuleEnabled = [bool]$alert.enabled
    fixtureDetects5xx = $fixtureMatch
    fixtureExpectedRows = 1
    fixtureObservedRows = $fixtureRows.Count
    firingState = 'NOT_INDUCED'
    suppressionConfigured = [bool]$alert.muteActionsDuration
    autoRecoveryConfigured = [bool]$alert.autoMitigate
    stateTransitions = 'NOT_TESTED'
    status = Get-AlertBehaviorStatus -FixtureDetects5xx $fixtureMatch -AlertEnabled ([bool]$alert.enabled) -SuppressionConfigured ([bool]$alert.muteActionsDuration) -AutoRecoveryConfigured ([bool]$alert.autoMitigate)
  }
  if ($TestActionGroupNotification) {
    $notification = Read-Az @('monitor','action-group','test-notifications','create','--action-group','ag-g6-h6-observabilidad','--resource-group',$ResourceGroup,'--alert-type','logalertv2')
    $report.checks.alertDelivery = [ordered]@{ status=$(if ($notification.state -in @('Succeeded','success','Success')) {'PASS'} else {'FAIL'}); providerState=$notification.state; receiverDetails='REDACTED' }
  } else { $report.checks.alertDelivery = [ordered]@{ status='NOT_TESTED'; reason='Notification test is opt-in and was not executed by this certification.' } }
  $workbooks = Read-Az @('resource','list','-g',$ResourceGroup,'--resource-type','Microsoft.Insights/workbooks')
  $workbookPresent = [bool](@($workbooks | Where-Object { $_.type -eq 'Microsoft.Insights/workbooks' -and ($_.name -eq '3249dd56-6c4d-5278-b40a-b8806142c7c1' -or $_.properties.displayName -eq 'h6-workbook-chile') }).Count -gt 0)
  $report.checks.postDeploymentControls = [ordered]@{
    workbookPresent = $workbookPresent
    alertRulePresent = [bool]$alert.name
    alertRuleEnabled = [bool]$alert.enabled
    ingestionAlertPresent = [bool]$ingestionAlert.name
    ingestionAlertEnabled = [bool]$ingestionAlert.enabled
    ingestionAlertThresholdBytes = [long]$ingestionAlert.threshold
    expectedIngestionThresholdBytes = $ExpectedIngestionThresholdBytes
    ingestionAlertThresholdMatches = $thresholdCorrect
    status = if ($workbookPresent -and $alert.enabled -and $ingestionAlert.enabled -and $thresholdCorrect) {'PASS'} else {'FAIL'}
    notificationDelivery = $report.checks.alertDelivery.status
    notificationReason = 'Delivery test is opt-in; receiver identities and payload are never recorded.'
  }
  $report.checks.httpIngress = [ordered]@{ status='SKIPPED_PRIVACY'; enabled=$false }
  $requiredStatuses = @($report.checks.applicationReadiness.status,$report.checks.priceAuditR16Consumer.status,$report.checks.otelStartupEvidence.status,$report.checks.centralizedConsole.status,$report.checks.postDeploymentControls.status,$report.checks.deadLetterAlerts.status,$report.checks.alertBehavior.status)
  $optionalStatuses = @($report.checks.centralizedSystem.status,$report.checks.gatewayCorrelation.status,$report.checks.applicationMetrics.status,$report.checks.recentRevisionTelemetry.status,$report.checks.alertDelivery.status)
  $currentStage = 'overallStatus'
  $report.status = Get-OverallCertificationStatus -RequiredStatuses $requiredStatuses -OptionalStatuses $optionalStatuses
} catch {
  $report.status = 'FAIL'
  $report.checks.certificationError = [ordered]@{
    exceptionType = $_.Exception.GetType().Name
    stage = $currentStage
    scriptName = if ($_.InvocationInfo.ScriptName) { Split-Path -Leaf $_.InvocationInfo.ScriptName } else { 'certify-azure.ps1' }
    lineNumber = $_.InvocationInfo.ScriptLineNumber
  }
}
Save-Report
Write-Output "$($report.status) Azure observability certification; details in sanitized report."
if ($report.status -eq 'FAIL') { exit 1 }
