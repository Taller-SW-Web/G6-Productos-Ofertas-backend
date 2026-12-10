#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Check','Stage','Promote','Rollback')][string]$Action = 'Check',
    [Parameter(Mandatory)][guid]$SubscriptionId,
    [Parameter(Mandatory)][string]$ParametersFile,
    [Parameter(Mandatory)][string]$ArtifactsDirectory,
    [Parameter(Mandatory)][string]$GatewaySha,
    [Parameter(Mandatory)][string]$DocsSha,
    [Parameter(Mandatory)][string]$StateFile,
    [string]$TestReceipt
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$group = 'rg-g6-aca-chile'
$apimName = 'apim-g6-productos-chile'
$apiId = 'g6-productos-ofertas'
$apiVersion = '2024-05-01'
$root = Split-Path $PSScriptRoot
$params = Get-Content -LiteralPath $ParametersFile -Raw | ConvertFrom-Json -AsHashtable
$manifestPath = Join-Path $ArtifactsDirectory 'operation-security.json'
$openApiPath = Join-Path $ArtifactsDirectory 'gateway-filtered.json'
$compactPath = Join-Path $ArtifactsDirectory 'gateway-filtered.compact.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
$revision = [string]$params.releaseRevision
if ($revision -notmatch '^[1-9][0-9]{0,7}$' -or [int]$revision -lt 2) { throw 'Revisión oficial inválida' }
$revisionId = "$apiId;rev=$revision"
$apimPath = "/subscriptions/$SubscriptionId/resourceGroups/$group/providers/Microsoft.ApiManagement/service/$apimName"
$armBase = "https://management.azure.com$apimPath"
$apiUrl = "$armBase/apis/$apiId"
$revisionUrl = "$armBase/apis/$revisionId"

function Invoke-AzCommand {
    param([string[]]$Arguments)
    $output = az @Arguments --only-show-errors
    if ($LASTEXITCODE -ne 0) { throw "Azure CLI falló en $($Arguments[0]) $($Arguments[1])" }
    return $output
}

function Invoke-ApimArm {
    param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
    if ($Url -notlike "$armBase/*" -and $Url -ne $armBase) { throw 'Admin URL inesperada' }
    if ($Url -notmatch 'api-version=') {
        $separator = if ($Url.Contains('?')) { '&' } else { '?' }
        $Url += "${separator}api-version=$apiVersion"
    }
    $headers = @{ Authorization = "Bearer $armToken" }
    if ($IfMatch) { $headers['If-Match'] = $IfMatch }
    $request = @{
        Uri = $Url; Method = $Method; Headers = $headers; SkipHttpErrorCheck = $true
        MaximumRedirection = 0; TimeoutSec = 25
    }
    if ($null -ne $Body) {
        $request.ContentType = 'application/json'
        $request.Body = $Body | ConvertTo-Json -Depth 100 -Compress
    }
    $reply = Invoke-WebRequest @request
    if ($AllowMissing -and $reply.StatusCode -eq 404) { return $null }
    if ($reply.StatusCode -lt 200 -or $reply.StatusCode -ge 300) { throw "ARM $Method devolvió $($reply.StatusCode)" }
    $value = if ($reply.Content) { $reply.Content | ConvertFrom-Json -AsHashtable } else { $null }
    return @{ value = $value; etag = ($reply.Headers['ETag'] -join '') }
}

function Set-ApiPolicy {
    param([string]$Xml, [string]$ETag)
    [void](Invoke-ApimArm "$revisionUrl/policies/policy" 'PUT' @{properties=@{format='rawxml';value=$Xml}} -IfMatch $ETag)
}

function Set-CurrentRevision {
    param([string]$TargetId)
    $releaseId = 'h6-' + [guid]::NewGuid().ToString('n')
    [void](Invoke-ApimArm "$apiUrl/releases/$releaseId" 'PUT' @{ properties=@{apiId="$apimPath/apis/$TargetId"} })
    for ($i=0; $i -lt 10; $i++) {
        $current = (Invoke-ApimArm $apiUrl).value.properties.apiRevision
        if ("$apiId;rev=$current" -eq $TargetId) { return }
        Start-Sleep -Seconds 3
    }
    throw 'Azure no confirmó la revisión actual'
}

function Assert-Staged {
    param([switch]$AllowCurrent)
    $staged = (Invoke-ApimArm $revisionUrl).value.properties
    if ($staged.path -ne 'api/v1' -or $staged.serviceUrl -ne $params.gatewayBackendUrl -or
        $staged.subscriptionRequired -ne $false -or ($staged.isCurrent -and -not $AllowCurrent)) {
        throw 'La revisión de Azure no coincide con la revisión protegida esperada'
    }
    $operations = @{}
    $page = "$revisionUrl/operations"
    while ($page) {
        $list = (Invoke-ApimArm $page).value
        foreach ($row in $list.value) {
            if ($operations.ContainsKey($row.name)) { throw 'Identificador APIM duplicado' }
            $operations[$row.name] = $row.properties
        }
        $page = $list['nextLink']
    }
    if ($operations.Count -ne $manifest.operations.Count) { throw 'El inventario real tiene una cantidad distinta' }
    foreach ($expected in $manifest.operations) {
        $current = $operations[$expected.apimOperationId]
        if (-not $current -or $current.method -cne $expected.method -or $current.urlTemplate -cne $expected.path) {
            throw "Operación distinta en Azure: $($expected.operationId)"
        }
        $policy = (Invoke-ApimArm "$revisionUrl/operations/$($expected.apimOperationId)/policies/policy?format=rawxml").value.properties.value
        [xml]$parsed = $policy
        if (-not $parsed.SelectSingleNode('/policies/inbound/base') -or $policy -match '\{\{(?:operation-id|required-roles|required-scopes|allowed-clients)\}\}') {
            throw "Política incompleta: $($expected.operationId)"
        }
        if ($expected.secured) {
            $jwt = $parsed.SelectSingleNode('/policies/inbound/validate-jwt')
            if (-not $jwt) { throw "Política JWT ausente: $($expected.operationId)" }
            $required = @{
                expectedIdentityType=$expected.identityType; requiredRolesCsv=($expected.roles -join ',')
                requiredScopesCsv=($expected.scopes -join ','); allowedClientsCsv=($expected.allowedClients -join ',')
                m2mAudience=[string]$expected.audience
            }
            foreach ($entry in $required.GetEnumerator()) {
                $variable = $parsed.SelectSingleNode("/policies/inbound/set-variable[@name='$($entry.Key)']")
                if (-not $variable -or $variable.GetAttribute('value') -cne $entry.Value) {
                    throw "Autorización APIM distinta para $($expected.operationId): $($entry.Key)"
                }
            }
        }
    }
    $global = Invoke-ApimArm "$revisionUrl/policies/policy?format=rawxml"
    [xml]$xml = $global.value.properties.value
    $guard = $xml.SelectSingleNode('/policies/inbound/ip-filter[@action="allow"]')
    if (-not $guard) { throw 'La revisión no conserva la barrera de homologación' }
    $ips = @($guard.SelectNodes('address') | ForEach-Object InnerText)
    if (Compare-Object @($params.releaseTestIps) $ips) { throw 'La barrera de homologación tiene IPs distintas' }
    return @{ policy=$xml; guard=$guard; etag=$global.etag }
}

function Assert-Receipt {
    if (-not $TestReceipt) { throw 'Falta el comprobante de certificación real de la revisión' }
    $receipt = Get-Content -LiteralPath $TestReceipt -Raw | ConvertFrom-Json -AsHashtable
    if ($receipt.revision -ne $revision -or $receipt.operationSetSha256 -ne $manifest.operationSetSha256 -or
        $receipt.gatewayDigest -ne $params.expectedGatewayDigest -or $receipt.environment -ne 'azure-chile') {
        throw 'La certificación corresponde a otro conjunto o entorno'
    }
    $captured = [DateTimeOffset]::Parse([string]$receipt.capturedAtUtc)
    if ($captured -gt [DateTimeOffset]::UtcNow -or $captured -lt [DateTimeOffset]::UtcNow.AddHours(-24)) {
        throw 'La certificación está vencida'
    }
    $expected = @($manifest.operations | ForEach-Object operationId)
    $passing = @($receipt.operations | Where-Object { $_.result -eq 'PASS' -and $_.evidenceRef } | ForEach-Object operationId)
    if ($passing.Count -ne $expected.Count -or (Compare-Object $expected $passing)) {
        throw 'Falta certificación real de una o más operaciones'
    }
    $receiptByOperation = @{}
    foreach ($item in $receipt.operations) { $receiptByOperation.Add($item.operationId, $item) }
    foreach ($operation in $manifest.operations) {
        $actors = @()
        if ($operation.authSchemes -contains 'userBearer') { $actors += 'userBearer' }
        if ($operation.authSchemes -contains 'serviceBearer') {
            $actors += @($operation.allowedClients | ForEach-Object { "serviceBearer:$_" })
        }
        if ($actors.Count -gt 0 -and (Compare-Object $actors @($receiptByOperation[$operation.operationId].actors))) {
            throw "Certificación incompleta de identidades: $($operation.operationId)"
        }
    }
    foreach ($control in @('jwt','roles','scopes','g5','cors','correlation','429','multipart','exports','internalExcluded','gatewayConnectivity','telemetry','rollback')) {
        if ($control -eq 'g5' -and -not $manifest.g5Flag) { continue }
        if ($receipt.controls[$control].result -ne 'PASS' -or -not $receipt.controls[$control].evidenceRef) {
            throw "Falta evidencia real de $control"
        }
    }
}

$armToken = Invoke-AzCommand @('account','get-access-token','--subscription',"$SubscriptionId",'--resource','https://management.azure.com/','--query','accessToken','-o','tsv')
if (-not $armToken) { throw 'No hay sesión de administración disponible' }

if ($Action -eq 'Rollback') {
    $saved = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json -AsHashtable
    if ($saved.apimPath -ne $apimPath -or $saved.target -ne $revisionId -or $saved.previous -notmatch '^g6-productos-ofertas;rev=[1-9][0-9]{0,7}$') {
        throw 'El registro de reversión corresponde a otro despliegue'
    }
    if ((Invoke-ApimArm $apiUrl).value.properties.apiRevision -ne $revision) { throw 'La revisión objetivo no recibe el tráfico actual' }
    Set-ApiPolicy -Xml $saved.restrictedPolicy -ETag '*'
    Set-CurrentRevision $saved.previous
    Write-Output "Revisión anterior restaurada: $($saved.previous)"
    return
}

python (Join-Path $root 'validate-parameters.py') $ParametersFile --openapi $openApiPath --compact-openapi $compactPath --manifest $manifestPath --expected-docs-sha $DocsSha --expected-gateway-sha $GatewaySha
if ($LASTEXITCODE) { throw 'No pasó la validación local de la revisión oficial' }

$apim = (Invoke-ApimArm $armBase).value
if ($apim.properties.provisioningState -ne 'Succeeded' -or $apim.sku.name -ne 'Developer' -or -not $apim.identity.principalId -or
    $apim.properties.virtualNetworkConfiguration.subnetResourceId -ine $params.apimSubnetResourceId) { throw 'La instancia APIM existente no coincide con la recuperación aprobada' }
$gateway = Invoke-AzCommand @('containerapp','show','--name','api-gateway','--resource-group',$group,'--subscription',"$SubscriptionId",'-o','json') | ConvertFrom-Json -AsHashtable
$traffic = @($gateway.properties.configuration.ingress.traffic | Where-Object { $_.weight -gt 0 })
if ($traffic.Count -ne 1 -or $traffic[0].weight -ne 100) { throw 'El Gateway tiene tráfico distribuido' }
$active = if ($traffic[0]['latestRevision']) { $gateway.properties.latestReadyRevisionName } else { $traffic[0].revisionName }
$ingress = $gateway.properties.configuration.ingress
if ($active -ne $params.expectedGatewayRevision -or $ingress.external -ne $true -or $ingress.allowInsecure -ne $false -or
    "https://$($ingress.fqdn)/api/v1" -cne $params.gatewayBackendUrl) { throw 'El Gateway actual cambió desde el preflight' }
$aca = Invoke-AzCommand @('containerapp','revision','show','--name','api-gateway','--resource-group',$group,'--revision',$active,'--subscription',"$SubscriptionId",'-o','json') | ConvertFrom-Json -AsHashtable
$container = @($aca.properties.template.containers | Where-Object { $_.name -eq 'api-gateway' })
$g5 = @($container.env | Where-Object { $_.name -eq 'GATEWAY_G5_H5_ENABLED' })
if ($container.Count -ne 1 -or -not $container[0].image.EndsWith("@$($params.expectedGatewayDigest)") -or
    $g5.Count -gt 1 -or ($g5.Count -eq 1 -and $g5[0]['secretRef']) -or
    [bool]($g5.Count -eq 1 -and $g5[0].value -eq 'true') -ne $manifest.g5Flag) { throw 'La imagen activa o la bandera G5 no corresponden al manifiesto' }

$telemetryRoles = Invoke-AzCommand @(
    'role','assignment','list','--subscription',"$SubscriptionId",
    '--assignee-object-id',$apim.identity.principalId,'--scope',$params.applicationInsightsResourceId,
    '--role','3913510d-42f4-4e42-8a64-420c390055eb','--include-inherited',
    '--fill-principal-name','false','--fill-role-definition-name','false','-o','json'
)
if (@($telemetryRoles | ConvertFrom-Json -AsHashtable).Count -lt 1) { throw 'Falta Monitoring Metrics Publisher para la identidad de APIM en Application Insights' }

if ($Action -eq 'Check') {
    Write-Output "Preflight de solo lectura completo para $active y revisión APIM $revision."
    return
}

if ($Action -eq 'Stage') {
    $baseApi = Invoke-ApimArm $apiUrl -AllowMissing
    if (-not $baseApi) {
        [void](Invoke-ApimArm $apiUrl 'PUT' @{properties=@{
            displayName='G6 Productos y Ofertas'; path='api/v1'; protocols=@('https')
            serviceUrl=$params.gatewayBackendUrl; subscriptionRequired=$false
        }})
        $baseApi = Invoke-ApimArm $apiUrl
    }
    $baseRevision = [string]$baseApi.value.properties.apiRevision
    if ($baseApi.value.properties.path -ne 'api/v1' -or $baseApi.value.properties.subscriptionRequired -ne $false -or $baseRevision -eq $revision) {
        throw 'La ruta base no coincide o la revisión objetivo ya es actual'
    }
    $existing = Invoke-ApimArm $revisionUrl -AllowMissing
    if ($existing) { throw 'La revisión existe. Selecciona un número nuevo para mantener la revisión anterior intacta' }
    [void](Invoke-AzCommand @('apim','api','revision','create','--subscription',"$SubscriptionId",'--resource-group',$group,'--service-name',$apimName,'--api-id',$apiId,'--api-revision',$revision,'-o','none'))
    $ipNodes = ($params.releaseTestIps | ForEach-Object { "<address>$_</address>" }) -join ''
    $shield = '<policies><inbound><ip-filter action="allow">' + $ipNodes + '</ip-filter><base /></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>'
    $clonedPolicy = Invoke-ApimArm "$revisionUrl/policies/policy?format=rawxml" -AllowMissing
    $clonedETag = if ($clonedPolicy) { $clonedPolicy.etag } else { '' }
    Set-ApiPolicy -Xml $shield -ETag $clonedETag

    $temp = Join-Path ([IO.Path]::GetTempPath()) ('g6-apim-' + [guid]::NewGuid().ToString('n'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    $template = Join-Path $temp 'main.json'
    $armParams = Join-Path $temp 'parameters.json'
    try {
        [void](Invoke-AzCommand @('bicep','build','--file',(Join-Path $root 'main.bicep'),'--outfile',$template))
        $verifier = @('--mode','release-structure','--template',$template,'--filtered-openapi',$openApiPath,
                      '--manifest',$manifestPath,'--expected-gateway-sha',$GatewaySha,'--expected-docs-sha',$DocsSha)
        if ($manifest.g5Authorized) { $verifier += '--g5-authorized' }
        python (Join-Path $root 'verify-arm-template.py') @verifier
        if ($LASTEXITCODE) { throw 'El ARM compilado no conserva la estructura oficial esperada' }
        $templateObject = Get-Content -LiteralPath $template -Raw | ConvertFrom-Json -AsHashtable
        $values = @{}
        foreach ($key in $templateObject.parameters.Keys) {
            if ($params.ContainsKey($key)) { $values[$key] = @{ value=$params[$key] } }
        }
        $values.releaseManifest = @{value=$manifest}
        $values.releaseOpenApi = @{value=(Get-Content -LiteralPath $compactPath -Raw | ConvertFrom-Json -AsHashtable)}
        $values.apimName = @{value=$apimName}
        @{ '$schema'='https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'; contentVersion='1.0.0.0'; parameters=$values } |
            ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $armParams -Encoding utf8NoBOM
        $deploy = @('--subscription',"$SubscriptionId",'--resource-group',$group,'--template-file',$template,'--parameters',"@$armParams",'-o','none')
        [void](Invoke-AzCommand (@('deployment','group','validate') + $deploy))
        [void](Invoke-AzCommand (@('deployment','group','create','--mode','Incremental','--name',"g6-apim-revision-$revision") + $deploy))
    } finally {
        foreach ($file in @($template,$armParams)) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
    $verified = Assert-Staged
    @{ apimPath=$apimPath; target=$revisionId; previous="$apiId;rev=$baseRevision"; restrictedPolicy=$verified.policy.OuterXml } |
        ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $StateFile -Encoding utf8NoBOM
    Write-Output "El conjunto completo quedó en la revisión protegida $revision. La revisión actual es $baseRevision."
    return
}

Assert-Receipt
$saved = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json -AsHashtable
$currentRev = (Invoke-ApimArm $apiUrl).value.properties.apiRevision
if ($saved.apimPath -ne $apimPath -or $saved.target -ne $revisionId -or $saved.previous -ne "$apiId;rev=$currentRev") {
    throw 'El estado vigente difiere del registro de reversión'
}
$ready = Assert-Staged
$restricted = $ready.policy.OuterXml
$gate = $ready.guard
[void]$gate.ParentNode.RemoveChild($gate)
try {
    Set-CurrentRevision $revisionId
    Set-ApiPolicy -Xml $ready.policy.OuterXml -ETag $ready.etag
    $sample = $manifest.operations | Where-Object { $_.method -ceq 'GET' -and $_.secured -and $_.path -notmatch '[{}]' } | Select-Object -First 1
    if (-not $sample) { throw 'No hay una lectura protegida para verificar la publicación' }
    $probe = Invoke-WebRequest -Uri "https://$apimName.azure-api.net/api/v1$($sample.path)" -SkipHttpErrorCheck -MaximumRedirection 0 -TimeoutSec 20
    if ($probe.StatusCode -ne 401) { throw "La lectura sin JWT respondió $($probe.StatusCode)" }
    Write-Output "Revisión $revision actual y validación negativa de borde completada."
} catch {
    $failure = $_
    Set-ApiPolicy -Xml $restricted -ETag '*'
    if ((Invoke-ApimArm $apiUrl).value.properties.apiRevision -eq $revision) {
        Set-CurrentRevision $saved.previous
    }
    throw $failure
}
