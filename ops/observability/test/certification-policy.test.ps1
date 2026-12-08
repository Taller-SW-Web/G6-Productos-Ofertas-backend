$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\certification-policy.ps1')

if (-not (Test-IngestionThresholdBytes -ObservedBytes 500000000 -ExpectedBytes 500000000)) {
  throw 'ALT-H6-03 500,000,000-byte threshold should pass.'
}
if (Test-IngestionThresholdBytes -ObservedBytes 0.5 -ExpectedBytes 500000000) {
  throw 'A GB-scale decimal must not pass a byte comparison.'
}
if (Test-IngestionThresholdBytes -ObservedBytes 500000000 -ExpectedBytes 500000001) {
  throw 'A mismatched expected byte threshold must fail.'
}
$startupQuery = New-StartupEvidenceQuery -Sha ('a' * 40) -Services @('api-gateway','pricing-svc') -LookbackDays 30
if ($startupQuery -notmatch 'TimeGenerated > ago\(30d\)' -or
    $startupQuery -notmatch "Properties\.version.*$([regex]::Escape('a' * 40))" -or
    $startupQuery -notmatch 'Properties\.revision' -or
    $startupQuery -notmatch 'by AppRoleName, Revision') {
  throw 'Startup evidence must use the independent historical lookback and match SHA plus exact revision.'
}
$certifier = Get-Content (Join-Path $PSScriptRoot '..\certify-azure.ps1') -Raw
if ($certifier -notmatch '\$deadline = \$startedAt\.AddMinutes\(\$IngestionWaitMinutes\)' -or
    $certifier -notmatch 'TimeGenerated > ago\(\$\{IngestionWaitMinutes\}m\)') {
  throw 'The ingestion wait and recent-telemetry window must remain separately bounded.'
}

$service = 'api-gateway'
$sha = 'a' * 40
$revision = [pscustomobject]@{
  name = 'api-gateway--000001'
  properties = [pscustomobject]@{
    template = [pscustomobject]@{
      containers = @([pscustomobject]@{
        name = $service
        image = "ghcr.io/taller-sw-web/g6-productos-ofertas-backend/$service@sha256:$('b' * 64)"
        env = @(
          [pscustomobject]@{ name='G6_OTEL_ENABLED'; value='true' },
          [pscustomobject]@{ name='G6_OTEL_EXPORTER'; value='azure' },
          [pscustomobject]@{ name='G6_OTEL_ENVIRONMENT'; value='azure-chile' },
          [pscustomobject]@{ name='G6_SERVICE_VERSION'; value=$sha },
          [pscustomobject]@{ name='G6_OTEL_SAMPLING_RATIO'; value='0.1' },
          [pscustomobject]@{ name='APPLICATIONINSIGHTS_CONNECTION_STRING'; secretRef='appinsights-connection-string' }
        )
      })
    }
  }
}
$app = [pscustomobject]@{ properties=[pscustomobject]@{ configuration=[pscustomobject]@{ secrets=@([pscustomobject]@{name='appinsights-connection-string'})} } }
if (-not (Test-RevisionOtelConfiguration -Revision $revision -App $app -Service $service -Sha $sha -SamplingRatio '0.1')) {
  throw 'The expected immutable image digest, SHA version, OTel settings and secretRef should pass.'
}
$revision.properties.template.containers[0].env[3].value = 'c' * 40
if (Test-RevisionOtelConfiguration -Revision $revision -App $app -Service $service -Sha $sha -SamplingRatio '0.1') {
  throw 'A revision with a different G6_SERVICE_VERSION must fail.'
}
Write-Output 'PASS threshold units, historical revision startup, independent recent wait, and OTel/SHA policy'
