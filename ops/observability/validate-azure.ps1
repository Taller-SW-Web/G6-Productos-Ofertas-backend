param(
  [string]$ResourceGroup = 'rg-g6-aca-chile',
  [string]$Workspace = 'law-g6-apim-chile',
  [string]$ServiceBus = 'g6-sb-h5-chile-261127'
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$checkoutSha = (& git rev-parse HEAD)
$provenance = @{checkoutSha=$checkoutSha;sourceHead=$(if ($env:H6_SOURCE_HEAD) {$env:H6_SOURCE_HEAD} else {$checkoutSha});hasUncommittedChanges=(@(& git status --porcelain).Count -gt 0);runId=$env:GITHUB_RUN_ID;runAttempt=$env:GITHUB_RUN_ATTEMPT;event=$(if ($env:GITHUB_EVENT_NAME) {$env:GITHUB_EVENT_NAME} else {'local'});timestamp=[DateTime]::UtcNow.ToString('o')}
$records = [System.Collections.Generic.List[object]]::new()
function Read-Azure([string[]]$Arguments) {
  $result = & az @Arguments --only-show-errors -o json
  if ($LASTEXITCODE -ne 0) { throw "Azure read failed: $($Arguments[0..2] -join ' ')" }
  return ($result -join "`n" | ConvertFrom-Json)
}
$workspaceInfo = Read-Azure @('monitor','log-analytics','workspace','show','-g',$ResourceGroup,'-n',$Workspace,'--query','{id:id,customerId:customerId,retention:retentionInDays}')
$namespace = Read-Azure @('servicebus','namespace','show','-g',$ResourceGroup,'-n',$ServiceBus,'--query','{id:id,sku:sku.name,status:status}')
$apps = Read-Azure @('containerapp','list','-g',$ResourceGroup,'--query','[].{name:name,min:properties.template.scale.minReplicas,max:properties.template.scale.maxReplicas,running:properties.runningStatus}')
$definitions = Read-Azure @('monitor','metrics','list-definitions','--resource',$namespace.id,'--query','[?name.value==`DeadletteredMessages`].{name:name.value,dimensions:dimensions,aggregation:supportedAggregationTypes}')
function Query([string]$Name,[string]$Kql) {
  Write-Output "Validating $Name" | Out-Host
  $Kql = $Kql -replace '\r?\n',' '
  $rows = @(Read-Azure @('monitor','log-analytics','query','-w',$workspaceInfo.customerId,'--analytics-query',$Kql))
  $records.Add(@{name=$Name;result='PASS';rows=$rows.Count})
  return $rows
}
$schemas = @{}
foreach ($table in @('AppRequests','AppDependencies','AppTraces','AppExceptions','AppMetrics')) {
  $schemas[$table] = @(Query "schema/$table" "$table | getschema | project ColumnName,ColumnType")
}
$end = [DateTime]::UtcNow.ToString('o')
$start = [DateTime]::UtcNow.AddHours(-24).ToString('o')
foreach ($name in @('signals','http','dependencies','messaging','traces','logs','incidents','ingestion')) {
  $kql = (Get-Content "$root/queries/$name.kql" -Raw).Replace('{TimeRange:start}',$start).Replace('{TimeRange:end}',$end).Replace('{Service}','*').Replace('{Result}','*').Replace('{TraceId}','').Replace('{CorrelationId}','').Replace('{ClientId}','').Replace('{Operation}','').Replace('{Revision}','').Replace('{HttpStatus}','').Replace('{FailureCategory}','')
  $null = Query "workbook/$name" $kql
}
$fixture = @"
let AppTraces = print TimeGenerated=now(), AppRoleName='fixture', Properties=pack('event_name','http.server.request.failed','status',503);
"@ + (Get-Content "$root/queries/alert-http.kql" -Raw).Replace('__ERROR_COUNT_THRESHOLD__','0')
$alertRows = @(Query 'alert/5xx-query-fixture-Azure-engine' $fixture)
if ($alertRows.Count -ne 1 -or [int]$alertRows[0].Errors5xx -ne 1) { throw '5xx query fixture mismatch' }
$null = Query 'alert/ingestion-query-current-24h' (Get-Content "$root/queries/alert-ingestion.kql" -Raw)
$baseline = @(Query 'baseline/24h-read-only' 'AppRequests | where TimeGenerated > ago(24h) | summarize Requests=sum(ItemCount), Errors5xx=sumif(ItemCount,toint(ResultCode) between (500 .. 599)) by AppRoleName')
$report = @{provenance=$provenance;timestamp=[DateTime]::UtcNow.ToString('o');environment='Azure-read-only';workspace=$workspaceInfo;namespace=$namespace;containerApps=$apps;deadletterMetric=$definitions;schemas=$schemas;queries=$records;baseline=$baseline;deployment='NOT_EXECUTED';ingestion='NOT_ENABLED_BY_THIS_TASK';notifications='NOT_EXECUTED';recovery='NOT_EXECUTED'}
New-Item -ItemType Directory -Force "$root/evidence/generated" | Out-Null
$report | ConvertTo-Json -Depth 15 | Set-Content "$root/evidence/generated/azure-read-only.json"
Write-Output "PASS Azure read-only: $($records.Count) queries; deployment/ingestion/notifications not executed"
