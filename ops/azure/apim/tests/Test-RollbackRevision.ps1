#Requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$apimRoot = Split-Path $PSScriptRoot
$scriptPath = Join-Path $apimRoot 'scripts/Publicar-Revision.ps1'

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ('g6-rollback-test-' + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $tempDir | Out-Null

try {
    $paramsFile = Join-Path $tempDir 'parameters.json'
    $manifestFile = Join-Path $tempDir 'operation-security.json'
    $openApiFile = Join-Path $tempDir 'gateway-filtered.json'
    $compactFile = Join-Path $tempDir 'gateway-filtered.compact.json'
    $stateFile = Join-Path $tempDir 'state.json'

    @{
        releaseRevision = 2
        gatewayBackendUrl = 'https://api-gateway.calmgrass-aec0b33c.chilecentral.azurecontainerapps.io/api/v1'
        g7Issuer = 'https://g7.example'
        g7OpenIdConfigurationUrl = 'https://g7.example/.well-known/openid-configuration'
        g7Audience = 'g6-api'
        releaseTestIps = @('127.0.0.1')
        rateProfiles = @{}
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $paramsFile -Encoding utf8NoBOM

    @{
        operationSetSha256 = 'abc123'
        operations = @(
            @{
                operationId = 'getHealth'
                apimOperationId = 'get-health'
                method = 'GET'
                path = '/health'
                secured = $false
            },
            @{
                operationId = 'listProducts'
                apimOperationId = 'list-products'
                method = 'GET'
                path = '/products'
                secured = $true
            }
        )
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestFile -Encoding utf8NoBOM

    '{}' | Set-Content -LiteralPath $openApiFile -Encoding utf8NoBOM
    '{}' | Set-Content -LiteralPath $compactFile -Encoding utf8NoBOM
    '{}' | Set-Content -LiteralPath $stateFile -Encoding utf8NoBOM

    $subId = [guid]'11111111-1111-1111-1111-111111111111'
    . $scriptPath -Action Rollback -SubscriptionId $subId -ParametersFile $paramsFile -ArtifactsDirectory $tempDir -GatewaySha ('a' * 40) -DocsSha ('b' * 40) -StateFile $stateFile

    $savedState = @{
        apimPath = "/subscriptions/$subId/resourceGroups/rg-g6-aca-chile/providers/Microsoft.ApiManagement/service/apim-g6-productos-chile"
        target = 'g6-productos-ofertas;rev=2'
        previous = 'g6-productos-ofertas;rev=1'
        restrictedPolicy = '<policies><inbound><ip-filter action="allow"><address>127.0.0.1</address></ip-filter><base /></inbound></policies>'
    }

    function Assert-Throws {
        param([scriptblock]$Block, [string]$ExpectedPattern, [string]$Label)
        $threw = $false
        try {
            & $Block
        } catch {
            $threw = $true
            if ($_.Exception.Message -notmatch $ExpectedPattern) {
                throw "[$Label] Error inesperado: $($_.Exception.Message) (esperado: $ExpectedPattern)"
            }
        }
        if (-not $threw) {
            throw "[$Label] Se esperaba excepción ($ExpectedPattern) pero no lanzó"
        }
    }

    # Escenario 1: Positivo - rev=1 válida con inventario y políticas completas
    $script:policyCalls = 0
    $script:switchCalls = 0
    function Set-ApiPolicy { param([string]$Xml, [string]$ETag) $script:policyCalls++ }
    function Set-CurrentRevision { param([string]$TargetId, [string]$ReleaseApiId) $script:switchCalls++; return 'h6-test' }
    function Invoke-ApimArm {
        param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
        if ($Url -match '/apis/g6-productos-ofertas$') {
            return @{ value = @{ properties = @{ apiRevision = '2' } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1$') {
            return @{ value = @{ properties = @{ path = 'api/v1'; serviceUrl = $params.gatewayBackendUrl; subscriptionRequired = $false } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/operations$') {
            return @{
                value = @{
                    value = @(
                        @{ name = 'get-health'; properties = @{ method = 'GET'; urlTemplate = '/health' } },
                        @{ name = 'list-products'; properties = @{ method = 'GET'; urlTemplate = '/products' } }
                    )
                }
            }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /></inbound></policies>' } } }
        }
        if ($Url -match '/operations/get-health/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /></inbound></policies>' } } }
        }
        if ($Url -match '/operations/list-products/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /><validate-jwt /></inbound></policies>' } } }
        }
        throw "URL no simulada: $Url"
    }

    $out = Invoke-SafeRollback -Saved $savedState
    if ($script:policyCalls -ne 1 -or $script:switchCalls -ne 1 -or ($out -join '') -notmatch 'rev=1') {
        throw 'Escenario positivo falló'
    }
    Write-Output 'PASS: Escenario positivo (rev=1 válida)'

    # Escenario 2: Negativo - rev=1 vacía (0 operaciones) -> falla antes de mutar rev=2
    $script:policyCalls = 0
    $script:switchCalls = 0
    function Invoke-ApimArm {
        param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
        if ($Url -match '/apis/g6-productos-ofertas$') { return @{ value = @{ properties = @{ apiRevision = '2' } } } }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1$') {
            return @{ value = @{ properties = @{ path = 'api/v1'; serviceUrl = $params.gatewayBackendUrl; subscriptionRequired = $false } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/operations$') {
            return @{ value = @{ value = @() } }
        }
        throw "URL no simulada: $Url"
    }
    Assert-Throws { Invoke-SafeRollback -Saved $savedState } '0 operaciones' 'Escenario rev=1 vacía'
    if ($script:policyCalls -ne 0 -or $script:switchCalls -ne 0) {
        throw 'Se mutó la revisión 2 ante un preflight fallido (rev=1 vacía)'
    }
    Write-Output 'PASS: Escenario negativo (rev=1 vacía no muta rev=2)'

    # Escenario 3: Negativo - rev=1 incompleta (falta operación)
    $script:policyCalls = 0
    $script:switchCalls = 0
    function Invoke-ApimArm {
        param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
        if ($Url -match '/apis/g6-productos-ofertas$') { return @{ value = @{ properties = @{ apiRevision = '2' } } } }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1$') {
            return @{ value = @{ properties = @{ path = 'api/v1'; serviceUrl = $params.gatewayBackendUrl; subscriptionRequired = $false } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/operations$') {
            return @{ value = @{ value = @(@{ name = 'get-health'; properties = @{ method = 'GET'; urlTemplate = '/health' } }) } }
        }
        throw "URL no simulada: $Url"
    }
    Assert-Throws { Invoke-SafeRollback -Saved $savedState } 'se esperaban 2' 'Escenario rev=1 incompleta'
    if ($script:policyCalls -ne 0 -or $script:switchCalls -ne 0) {
        throw 'Se mutó la revisión 2 ante inventario incompleto'
    }
    Write-Output 'PASS: Escenario negativo (rev=1 incompleta no muta rev=2)'

    # Escenario 4: Negativo - falta política JWT en operación protegida
    $script:policyCalls = 0
    $script:switchCalls = 0
    function Invoke-ApimArm {
        param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
        if ($Url -match '/apis/g6-productos-ofertas$') { return @{ value = @{ properties = @{ apiRevision = '2' } } } }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1$') {
            return @{ value = @{ properties = @{ path = 'api/v1'; serviceUrl = $params.gatewayBackendUrl; subscriptionRequired = $false } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/operations$') {
            return @{
                value = @{
                    value = @(
                        @{ name = 'get-health'; properties = @{ method = 'GET'; urlTemplate = '/health' } },
                        @{ name = 'list-products'; properties = @{ method = 'GET'; urlTemplate = '/products' } }
                    )
                }
            }
        }
        if ($Url -match '/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /></inbound></policies>' } } }
        }
        throw "URL no simulada: $Url"
    }
    Assert-Throws { Invoke-SafeRollback -Saved $savedState } 'validación JWT' 'Escenario falta JWT'
    if ($script:policyCalls -ne 0 -or $script:switchCalls -ne 0) {
        throw 'Se mutó la revisión 2 ante política sin JWT'
    }
    Write-Output 'PASS: Escenario negativo (falta JWT en rev=1 no muta rev=2)'

    # Escenario 5: Fallo parcial - preflight pasa, Set-CurrentRevision falla
    $script:policyCalls = 0
    $script:switchCalls = 0
    function Set-CurrentRevision { param([string]$TargetId, [string]$ReleaseApiId) throw 'ARM timeout al cambiar tráfico' }
    function Invoke-ApimArm {
        param([string]$Url, [string]$Method = 'GET', [hashtable]$Body, [switch]$AllowMissing, [string]$IfMatch)
        if ($Url -match '/apis/g6-productos-ofertas$') { return @{ value = @{ properties = @{ apiRevision = '2' } } } }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1$') {
            return @{ value = @{ properties = @{ path = 'api/v1'; serviceUrl = $params.gatewayBackendUrl; subscriptionRequired = $false } } }
        }
        if ($Url -match '/apis/g6-productos-ofertas;rev=1/operations$') {
            return @{
                value = @{
                    value = @(
                        @{ name = 'get-health'; properties = @{ method = 'GET'; urlTemplate = '/health' } },
                        @{ name = 'list-products'; properties = @{ method = 'GET'; urlTemplate = '/products' } }
                    )
                }
            }
        }
        if ($Url -match '/operations/list-products/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /><validate-jwt /></inbound></policies>' } } }
        }
        if ($Url -match '/policies/policy') {
            return @{ value = @{ properties = @{ value = '<policies><inbound><base /></inbound></policies>' } } }
        }
        throw "URL no simulada: $Url"
    }
    Assert-Throws { Invoke-SafeRollback -Saved $savedState } 'ARM timeout' 'Escenario fallo parcial'
    if ($script:policyCalls -ne 1) {
        throw 'En fallo parcial de Set-CurrentRevision se esperaba 1 llamada previa a Set-ApiPolicy'
    }
    Write-Output 'PASS: Escenario fallo parcial'
} finally {
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force
    }
}
