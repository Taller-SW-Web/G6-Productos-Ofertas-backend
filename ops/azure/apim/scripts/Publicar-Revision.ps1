#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Check','Stage','VerifyStage','Promote','Rollback','RehearseRollback')][string]$Action = 'Check',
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
    $uri = [uri]::new([uri]'https://management.azure.com', $Url)
    $path = [uri]::UnescapeDataString($uri.AbsolutePath).TrimEnd('/')
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'management.azure.com' -or $uri.Port -ne 443 -or
        $uri.UserInfo -or $uri.Fragment -or
        ($path -ine $apimPath -and -not $path.StartsWith("$apimPath/", [StringComparison]::OrdinalIgnoreCase))) {
        throw 'Admin URL inesperada'
    }
    $Url = $uri.AbsoluteUri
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
    param([string]$TargetId, [string]$ReleaseApiId = $apiId)
    $releaseId = 'h6-' + [guid]::NewGuid().ToString('n')
    $releaseUrl = "$armBase/apis/$ReleaseApiId/releases/$releaseId"
    [void](Invoke-ApimArm $releaseUrl 'PUT' @{ properties=@{apiId="$apimPath/apis/$TargetId";notes="H6 revisión verificada $TargetId"} })
    for ($i=0; $i -lt 10; $i++) {
        $current = (Invoke-ApimArm "$armBase/apis/$ReleaseApiId").value.properties.apiRevision
        if ("$ReleaseApiId;rev=$current" -eq $TargetId) { return $releaseId }
        Start-Sleep -Seconds 3
    }
    throw 'Azure no confirmó la revisión actual'
}

function Get-PolicyHash([string]$Value) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Value.Trim())
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}

function Assert-Staged {
    param([switch]$AllowCurrent)
    $staged = (Invoke-ApimArm $revisionUrl).value.properties
    if ($staged.path -ne 'api/v1' -or $staged.serviceUrl -ne $params.gatewayBackendUrl -or
        $staged.subscriptionRequired -ne $false -or ($staged['isCurrent'] -and -not $AllowCurrent)) {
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
        $next = $list['nextLink']
        $page = $null
        if ($next) {
            $nextPage = [uri]::new([uri]'https://management.azure.com', [string]$next)
            $listPath = ([uri]"$revisionUrl/operations").AbsolutePath
            if ([uri]::UnescapeDataString($nextPage.AbsolutePath) -ine [uri]::UnescapeDataString($listPath) -or
                -not $nextPage.Query) { throw 'Paginación fuera del inventario de la revisión protegida' }
            $page = "$revisionUrl/operations$($nextPage.Query)"
        }
    }
    if ($operations.Count -ne $manifest.operations.Count) { throw 'El inventario real tiene una cantidad distinta' }
    $hashes = [System.Collections.Generic.List[string]]::new()
    [xml]$securedTemplate = Get-Content -LiteralPath (Join-Path $root 'policies/operation-secured.xml') -Raw
    $claimSelector = '/policies/inbound/set-variable[@name="authDenialReason"]'
    $canonicalClaims = $securedTemplate.SelectSingleNode($claimSelector).GetAttribute('value') -replace '\s+', ' '
    foreach ($entry in @{issuer=$params.g7Issuer;'openid-config-url'=$params.g7OpenIdConfigurationUrl;audience=$params.g7Audience}.GetEnumerator()) {
        $name = "g6-h6-r$revision-g7-$($entry.Key)"
        $named = (Invoke-ApimArm "$armBase/namedValues/$name").value.properties
        if ($named.value -cne $entry.Value) { throw "El Named Value de G7 difiere: $name" }
    }
    foreach ($expected in $manifest.operations) {
        $current = $operations[$expected.apimOperationId]
        if (-not $current -or $current.method -cne $expected.method -or $current.urlTemplate -cne $expected.path) {
            throw "Operación distinta en Azure: $($expected.operationId)"
        }
        $policy = (Invoke-ApimArm "$revisionUrl/operations/$($expected.apimOperationId)/policies/policy?format=rawxml").value.properties.value
        $hashes.Add("$($expected.apimOperationId):$(Get-PolicyHash $policy)")
        [xml]$parsed = $policy
        if (-not $parsed.SelectSingleNode('/policies/inbound/base') -or $policy -match '\{\{(?:operation-id|required-roles|required-scopes|allowed-clients)\}\}') {
            throw "Política incompleta: $($expected.operationId)"
        }
        if ($expected.secured) {
            $jwt = $parsed.SelectSingleNode('/policies/inbound/validate-jwt')
            $claims = $parsed.SelectSingleNode($claimSelector)
            if (-not $jwt -or -not $claims -or
                ($claims.GetAttribute('value') -replace '\s+', ' ') -cne $canonicalClaims -or
                $jwt.GetAttribute('header-name') -cne 'Authorization' -or $jwt.GetAttribute('require-scheme') -cne 'Bearer' -or
                $jwt.GetAttribute('require-expiration-time') -eq 'false' -or $jwt.GetAttribute('require-signed-tokens') -eq 'false' -or
                $jwt.GetAttribute('failed-validation-httpcode') -ne '401' -or
                $jwt.SelectSingleNode('openid-config').GetAttribute('url') -cne "{{g6-h6-r$revision-g7-openid-config-url}}" -or
                $jwt.SelectSingleNode('issuers/issuer').InnerText -cne "{{g6-h6-r$revision-g7-issuer}}") {
                throw "Política JWT distinta para $($expected.operationId)"
            }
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
            $profile = $params.rateProfiles[$expected.rateProfile]
            $burst = $parsed.SelectSingleNode('/policies/inbound/rate-limit-by-key')
            $quota = $parsed.SelectSingleNode('/policies/inbound/quota-by-key')
            $concurrency = $parsed.SelectSingleNode('/policies/backend/limit-concurrency')
            $counterKey = '@((string)context.Variables["rateIdentity"] + ":' + $expected.operationId + '")'
            if (-not $burst -or -not $quota -or $burst.GetAttribute('calls') -ne [string]$profile.burstCalls -or
                $burst.GetAttribute('renewal-period') -ne [string]$profile.burstWindowSeconds -or
                $quota.GetAttribute('calls') -ne [string]$profile.quotaCalls -or
                $quota.GetAttribute('renewal-period') -ne [string]$profile.quotaWindowSeconds -or
                $burst.GetAttribute('counter-key') -cne $counterKey -or $quota.GetAttribute('counter-key') -cne $counterKey -or
                ($profile.maxConcurrency -eq 0 -and $concurrency) -or
                ($profile.maxConcurrency -gt 0 -and (-not $concurrency -or
                    $concurrency.GetAttribute('max-count') -ne [string]$profile.maxConcurrency -or
                    $concurrency.GetAttribute('key') -cne $counterKey))) {
                throw "Perfil de protección distinto: $($expected.operationId)"
            }
        }
    }
    $global = Invoke-ApimArm "$revisionUrl/policies/policy?format=rawxml"
    [xml]$xml = $global.value.properties.value
    $guard = $xml.SelectSingleNode('/policies/inbound/ip-filter[@action="allow"]')
    if (-not $guard) { throw 'La revisión no conserva la barrera de homologación' }
    $ips = @($guard.SelectNodes('address') | ForEach-Object InnerText)
    if (Compare-Object @($params.releaseTestIps) $ips) { throw 'La barrera de homologación tiene IPs distintas' }
    $hashes.Add("api:$(Get-PolicyHash $global.value.properties.value)")
    return @{ policy=$xml; guard=$guard; etag=$global.etag; policySha256=(Get-PolicyHash ($hashes -join [char]10)) }
}

function Assert-RollbackRehearsal {
    param([hashtable]$Saved)
    $rehearsal = $Saved['rollbackRehearsal']
    if (-not $rehearsal -or $rehearsal.forward -notmatch '^h6-[a-f0-9]{32}$' -or
        $rehearsal.backward -notmatch '^h6-[a-f0-9]{32}$' -or $rehearsal.forward -eq $rehearsal.backward) {
        throw 'Falta un ensayo de reversión registrado en Azure'
    }
    $testApi = 'g6-h6-rollback-check'
    $uri = "$armBase/apis/$testApi"
    for ($attempt=0; $attempt -lt 5; $attempt++) {
        $current = (Invoke-ApimArm $uri).value.properties
        $forwardReply = Invoke-ApimArm "$uri/releases/$($rehearsal.forward)" -AllowMissing
        $backwardReply = Invoke-ApimArm "$uri/releases/$($rehearsal.backward)" -AllowMissing
        if ($forwardReply -and $backwardReply) {
            $forward = $forwardReply.value.properties
            $backward = $backwardReply.value.properties
            $forwardDate = [DateTimeOffset]$forward.createdDateTime
            $backwardDate = [DateTimeOffset]$backward.createdDateTime
            if ($current.apiRevision -eq '1' -and
                $forward.notes -ceq "H6 revisión verificada $testApi;rev=2" -and
                $backward.notes -ceq "H6 revisión verificada $testApi;rev=1" -and
                $forward.apiId -ieq "$apimPath/apis/$testApi" -and
                $backward.apiId -ieq "$apimPath/apis/$testApi" -and
                $forwardDate -le $backwardDate -and $forwardDate -ge [DateTimeOffset]::UtcNow.AddHours(-24)) {
                return
            }
        }
        Start-Sleep -Seconds 3
    }
    throw 'ARM no corrobora la transición y reversión del ensayo'
}

function Assert-Receipt {
    if (-not $TestReceipt) { throw 'Falta el comprobante de certificación real de la revisión' }
    $workspace = Invoke-AzCommand @('monitor','log-analytics','workspace','show','--subscription',"$SubscriptionId",
                                    '-g',$group,'-n','law-g6-apim-chile','--query','customerId','-o','tsv')
    $monitorToken = Invoke-AzCommand @('account','get-access-token','--subscription',"$SubscriptionId",
                                      '--resource','https://api.loganalytics.io','--query','accessToken','-o','tsv')
    $verificationArgs = @($manifestPath, $TestReceipt, $StateFile, $ParametersFile, $workspace)
    if ($params['releaseAcceptance'] -eq 'H6_TECHNICAL') {
        & (Join-Path $root 'tests/Probar-ClaimsAPIM.ps1') -ManifestPath $manifestPath
        $verificationArgs += (Join-Path $ArtifactsDirectory 'gateway-connectivity.json')
    }
    $monitorToken | node (Join-Path $root 'tests/verificar-certificacion.mjs') @verificationArgs
    if ($LASTEXITCODE) { throw 'Azure Monitor no corroboró la certificación de toda la revisión' }
}

function Assert-RollbackTarget {
    param([string]$TargetRevisionId)
    $targetUrl = "$armBase/apis/$TargetRevisionId"
    $targetReply = Invoke-ApimArm $targetUrl -AllowMissing
    if (-not $targetReply -or -not $targetReply.value -or -not $targetReply.value.properties) {
        throw "La revisión destino de rollback no existe en Azure: $TargetRevisionId"
    }
    $targetProps = $targetReply.value.properties
    if ($targetProps.path -ne 'api/v1' -or $targetProps.serviceUrl -ne $params.gatewayBackendUrl -or
        $targetProps.subscriptionRequired -ne $false) {
        throw "La revisión destino $TargetRevisionId no coincide con la configuración comercial esperada"
    }

    $operations = @{}
    $page = "$targetUrl/operations"
    while ($page) {
        $list = (Invoke-ApimArm $page).value
        foreach ($row in $list.value) {
            if ($operations.ContainsKey($row.name)) { throw 'Identificador APIM duplicado en revisión destino' }
            $operations[$row.name] = $row.properties
        }
        $next = $list['nextLink']
        $page = $null
        if ($next) {
            $nextPage = [uri]::new([uri]'https://management.azure.com', [string]$next)
            $listPath = ([uri]"$targetUrl/operations").AbsolutePath
            if ([uri]::UnescapeDataString($nextPage.AbsolutePath) -ine [uri]::UnescapeDataString($listPath) -or
                -not $nextPage.Query) { throw 'Paginación fuera del inventario de la revisión destino' }
            $page = "$targetUrl/operations$($nextPage.Query)"
        }
    }

    if ($operations.Count -eq 0) {
        throw "La revisión destino $TargetRevisionId está vacía (0 operaciones); rollback abortado para evitar 404"
    }
    if ($operations.Count -ne $manifest.operations.Count) {
        throw "La revisión destino $TargetRevisionId tiene $($operations.Count) operaciones; se esperaban $($manifest.operations.Count)"
    }

    $globalPolicy = Invoke-ApimArm "$targetUrl/policies/policy?format=rawxml" -AllowMissing
    if (-not $globalPolicy -or -not $globalPolicy.value -or -not $globalPolicy.value.properties.value) {
        throw "La revisión destino $TargetRevisionId no tiene política global"
    }

    foreach ($expected in $manifest.operations) {
        $current = $operations[$expected.apimOperationId]
        if (-not $current -or $current.method -cne $expected.method -or $current.urlTemplate -cne $expected.path) {
            throw "Operación incompatible o faltante en revisión destino ${TargetRevisionId}: $($expected.operationId)"
        }
        $opPolicy = Invoke-ApimArm "$targetUrl/operations/$($expected.apimOperationId)/policies/policy?format=rawxml" -AllowMissing
        if (-not $opPolicy -or -not $opPolicy.value -or -not $opPolicy.value.properties.value) {
            throw "Falta política en revisión destino ${TargetRevisionId} para $($expected.operationId)"
        }
        [xml]$parsed = $opPolicy.value.properties.value
        if (-not $parsed.SelectSingleNode('/policies/inbound/base')) {
            throw "Política incompleta en revisión destino ${TargetRevisionId} para $($expected.operationId)"
        }
        if ($expected.secured -and -not $parsed.SelectSingleNode('/policies/inbound/validate-jwt')) {
            throw "Falta validación JWT en revisión destino ${TargetRevisionId} para $($expected.operationId)"
        }
    }
}

function Invoke-SafeRollback {
    param([hashtable]$Saved)
    if ($Saved.apimPath -ne $apimPath -or $Saved.target -ne $revisionId -or $Saved.previous -notmatch '^g6-productos-ofertas;rev=[1-9][0-9]{0,7}$') {
        throw 'El registro de reversión corresponde a otro despliegue'
    }
    if ((Invoke-ApimArm $apiUrl).value.properties.apiRevision -ne $revision) { throw 'La revisión objetivo no recibe el tráfico actual' }
    Assert-RollbackTarget -TargetRevisionId $Saved.previous
    Set-ApiPolicy -Xml $Saved.restrictedPolicy -ETag '*'
    [void](Set-CurrentRevision $Saved.previous)
    Write-Output "Revisión anterior restaurada: $($Saved.previous)"
}

if ($MyInvocation.InvocationName -eq '.') { return }

$armToken = Invoke-AzCommand @('account','get-access-token','--subscription',"$SubscriptionId",'--resource','https://management.azure.com/','--query','accessToken','-o','tsv')
if (-not $armToken) { throw 'No hay sesión de administración disponible' }

if ($Action -eq 'Rollback') {
    $saved = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json -AsHashtable
    Invoke-SafeRollback -Saved $saved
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
    if ($existing) {
        if ($existing.value.properties['isCurrent'] -or $existing.value.properties.path -ne 'api/v1' -or
            $existing.value.properties.serviceUrl -ne $params.gatewayBackendUrl) {
            throw 'La revisión existente no se puede reutilizar'
        }
        [xml]$existingPolicy = (Invoke-ApimArm "$revisionUrl/policies/policy?format=rawxml").value.properties.value
        $existingGuard = $existingPolicy.SelectSingleNode('/policies/inbound/*[1][self::ip-filter and @action="allow"]')
        if (-not $existingGuard -or (Compare-Object @($params.releaseTestIps) @($existingGuard.SelectNodes('address') | ForEach-Object InnerText))) {
            throw 'La revisión existente no coincide con la protección aprobada'
        }
    } else {
        [void](Invoke-AzCommand @('apim','api','revision','create','--subscription',"$SubscriptionId",'--resource-group',$group,'--service-name',$apimName,'--api-id',$apiId,'--api-revision',$revision,'-o','none'))
        $ipNodes = ($params.releaseTestIps | ForEach-Object { "<address>$_</address>" }) -join ''
        $shield = '<policies><inbound><ip-filter action="allow">' + $ipNodes + '</ip-filter><base /></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>'
        $clonedPolicy = Invoke-ApimArm "$revisionUrl/policies/policy?format=rawxml" -AllowMissing
        $clonedETag = if ($clonedPolicy) { $clonedPolicy.etag } else { '' }
        Set-ApiPolicy -Xml $shield -ETag $clonedETag
    }

    $temp = Join-Path ([IO.Path]::GetTempPath()) ('g6-apim-' + [guid]::NewGuid().ToString('n'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    $template = Join-Path $temp 'main.json'
    $armParams = Join-Path $temp 'parameters.json'
    $importPath = Join-Path $temp 'apim-import.json'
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
        python (Join-Path $root 'export-apim-openapi.py') --input $compactPath --output $importPath --revision-title "G6 Productos y Ofertas"
        if ($LASTEXITCODE) { throw 'No se pudo adaptar el contrato aprobado para el importador de APIM' }
        $values.releaseOpenApi = @{value=(Get-Content -LiteralPath $importPath -Raw | ConvertFrom-Json -AsHashtable)}
        $values.apimName = @{value=$apimName}
        @{ '$schema'='https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'; contentVersion='1.0.0.0'; parameters=$values } |
            ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $armParams -Encoding utf8NoBOM
        $deploy = @('--subscription',"$SubscriptionId",'--resource-group',$group,'--template-file',$template,'--parameters',"@$armParams",'-o','none')
        [void](Invoke-AzCommand (@('deployment','group','validate') + $deploy))
        [void](Invoke-AzCommand (@('deployment','group','create','--mode','Incremental','--name',"g6-apim-revision-$revision") + $deploy))
    } finally {
        foreach ($file in @($template,$armParams,$importPath)) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
}

if ($Action -in @('Stage','VerifyStage')) {
    $baseRevision = (Invoke-ApimArm $apiUrl).value.properties.apiRevision
    if ($baseRevision -eq $revision) { throw 'La revisión protegida ya recibe el tráfico principal' }
    $deployment = Invoke-AzCommand @('deployment','group','show','--subscription',"$SubscriptionId",
        '-g',$group,'-n',"g6-apim-revision-$revision",'--query','properties','-o','json') |
        ConvertFrom-Json -AsHashtable
    if ($deployment.provisioningState -ne 'Succeeded') { throw 'La revisión no tiene un despliegue ARM completado' }
    $verified = Assert-Staged
    $stageState = @{apimPath=$apimPath; target=$revisionId; previous="$apiId;rev=$baseRevision"
        restrictedPolicy=$verified.policy.OuterXml; policySha256=$verified.policySha256
        stagedAtUtc=[DateTimeOffset]::UtcNow.ToString('o'); armDeploymentAtUtc=[string]$deployment.timestamp
        operationSetSha256=$manifest.operationSetSha256; gatewayDigest=$params.expectedGatewayDigest
    }
    if (Test-Path -LiteralPath $StateFile) {
        $prior = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json -AsHashtable
        if ($prior.target -eq $revisionId -and $prior.apimPath -eq $apimPath -and
            $prior.operationSetSha256 -eq $manifest.operationSetSha256 -and $prior['rollbackRehearsal']) {
            $stageState.rollbackRehearsal = $prior.rollbackRehearsal
        }
    }
    $stageState | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $StateFile -Encoding utf8NoBOM
    Write-Output "El conjunto completo quedó en la revisión protegida $revision. La revisión actual es $baseRevision."
    return
}

$saved = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json -AsHashtable
$currentRev = (Invoke-ApimArm $apiUrl).value.properties.apiRevision
if ($saved.apimPath -ne $apimPath -or $saved.target -ne $revisionId -or $saved.previous -ne "$apiId;rev=$currentRev") {
    throw 'El estado vigente difiere del registro de reversión'
}
if ($Action -eq 'RehearseRollback') {
    $testApi = 'g6-h6-rollback-check'
    $uri = "$armBase/apis/$testApi"
    $rehearsalApi = Invoke-ApimArm $uri -AllowMissing
    if (-not $rehearsalApi) {
        [void](Invoke-ApimArm $uri 'PUT' @{properties=@{
            displayName='G6 H6 rollback rehearsal'; path='h6-rollback-verification'; protocols=@('https')
            subscriptionRequired=$true
        }})
    }
    if ((Invoke-ApimArm $uri).value.properties.path -ne 'h6-rollback-verification' -or
        @((Invoke-ApimArm "$uri/operations").value.value).Count -gt 0) {
        throw 'El API de ensayo de rollback tiene operaciones o ruta inesperadas'
    }
    $testRevision = Invoke-ApimArm "$uri;rev=2" -AllowMissing
    if (-not $testRevision) {
        [void](Invoke-AzCommand @('apim','api','revision','create','--subscription',"$SubscriptionId",
            '--resource-group',$group,'--service-name',$apimName,'--api-id',$testApi,'--api-revision','2','-o','none'))
    }
    if (@((Invoke-ApimArm "$uri;rev=2/operations").value.value).Count -gt 0) {
        throw 'La revisión del ensayo de rollback tiene operaciones'
    }
    $forward = Set-CurrentRevision "$testApi;rev=2" $testApi
    $backward = Set-CurrentRevision "$testApi;rev=1" $testApi
    $saved.rollbackRehearsal = @{forward=$forward;backward=$backward}
    Assert-RollbackRehearsal $saved
    $saved | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $StateFile -Encoding utf8NoBOM
    Write-Output "Azure confirma la transición y reversión aislada: $forward / $backward."
    return
}

$ready = Assert-Staged
if ($ready.policySha256 -cne $saved.policySha256) { throw 'Las políticas cambiaron después del Stage' }
Assert-RollbackRehearsal $saved
Assert-Receipt
$restricted = $ready.policy.OuterXml
$gate = $ready.guard
[void]$gate.ParentNode.RemoveChild($gate)
try {
    [void](Set-CurrentRevision $revisionId)
    Set-ApiPolicy -Xml $ready.policy.OuterXml -ETag $ready.etag
    $sample = $manifest.operations | Where-Object { $_.method -ceq 'GET' -and $_.secured -and $_.path -notmatch '[{}]' } | Select-Object -First 1
    if (-not $sample) { throw 'No hay una lectura protegida para verificar la publicación' }
    $probeStatus = 0
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        $probe = Invoke-WebRequest -Uri "https://$apimName.azure-api.net/api/v1$($sample.path)" -SkipHttpErrorCheck -MaximumRedirection 0 -TimeoutSec 12
        $probeStatus = $probe.StatusCode
        if ($probeStatus -eq 401) { break }
        if ($probeStatus -notin @(403,404,503)) { throw "Rechazo JWT inesperado: $probeStatus" }
        Start-Sleep -Seconds 4
    }
    if ($probeStatus -ne 401) { throw "La lectura sin JWT respondió $probeStatus después de la propagación" }
    Write-Output "Revisión $revision actual y validación negativa de borde completada."
} catch {
    $failure = $_
    Set-ApiPolicy -Xml $restricted -ETag '*'
    if ((Invoke-ApimArm $apiUrl).value.properties.apiRevision -eq $revision) {
        [void](Set-CurrentRevision $saved.previous)
    }
    throw $failure
}
