# Prueba positiva/negativa del verificador generado. Solo altera temporalmente
# un checksum en el contenedor local etiquetado por este kit y lo restaura.
# Uso: pwsh -NoProfile -File ops/local-db/tests/test_manifest_validation.ps1
[CmdletBinding()]
param([string]$ContainerName = 'g6-pg17-local')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Se requiere Docker.' }
$label = (docker inspect --format '{{ index .Config.Labels "org.g6.kit" }}' $ContainerName 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $label -ne 'db-local-h5') {
  throw 'Prueba bloqueada: el contenedor no está etiquetado como base local del kit.'
}
$image = (docker inspect --format '{{.Config.Image}}' $ContainerName 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $image -ne 'postgres:17.11') {
  throw 'Prueba bloqueada: se requiere el contenedor postgres:17.11 del kit.'
}

$Kit = Split-Path $PSScriptRoot -Parent
$ManifestPath = Join-Path (Join-Path $Kit 'salida') 'manifiesto_g6_local.json'
$VerifierPath = Join-Path (Join-Path $Kit 'salida') 'g6_verificar_h5_local.sql'
if (-not (Test-Path $ManifestPath) -or -not (Test-Path $VerifierPath)) {
  throw 'Falta salida generada. Ejecuta primero instalar-local.ps1.'
}
$Manifest = Get-Content -Raw -Encoding utf8 $ManifestPath | ConvertFrom-Json
if ($Manifest.migrations.Count -ne 44) { throw 'El manifiesto no contiene 44 fuentes.' }
$Target = $Manifest.migrations[0]
$TestSha = if ($Target.sha256 -eq ('f' * 64)) { 'e' * 64 } else { 'f' * 64 }

function Invoke-ExistingInstall {
  $installer = Join-Path $Kit 'instalar-local.ps1'
  $output = @(& pwsh -NoProfile -File $installer -ContainerName $ContainerName 2>&1)
  return [pscustomobject]@{ ExitCode=$LASTEXITCODE; Output=($output -join "`n") }
}

function Get-LedgerState {
  $query = "SELECT count(*)||':'||md5(string_agg(source_repo||':'||source_path||':'||sha256::text,'|' ORDER BY source_repo,source_path)) FROM g6_local.applied_migrations"
  $ledger = (docker exec $ContainerName psql -X -U postgres -d g6_local -Atc $query 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw 'No se pudo leer el estado del ledger.' }
  $products = (docker exec $ContainerName psql -X -U postgres -d g6_local -Atc 'SELECT count(*) FROM catalog.products' 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw 'No se pudo leer el conteo de productos.' }
  return "$ledger`:$products"
}

function Set-LedgerChecksum([string]$Checksum) {
  $sql = "WITH updated AS (UPDATE g6_local.applied_migrations SET sha256=:'source_sha' WHERE source_repo=:'source_repo' AND source_path=:'source_path' RETURNING 1) SELECT count(*) FROM updated;"
  $updated = $sql | docker exec -i $ContainerName psql -X -U postgres -d g6_local -At -v ON_ERROR_STOP=1 `
    -v "source_repo=$($Target.repo)" -v "source_path=$($Target.path)" -v "source_sha=$Checksum"
  if ($LASTEXITCODE -ne 0 -or ([string]$updated).Trim() -ne '1') {
    throw 'No se pudo preparar/restaurar exactamente el checksum de prueba.'
  }
}

$positive = Invoke-ExistingInstall
if ($positive.ExitCode -ne 0) { throw "Prueba positiva falló: $($positive.Output)" }
Write-Host 'Segunda ejecución positiva con los 44 checksums: PASS'

$before = Get-LedgerState
Set-LedgerChecksum $TestSha
$tampered = Get-LedgerState
try {
  $negative = Invoke-ExistingInstall
  if ($negative.ExitCode -eq 0 -or $negative.Output -notlike '*MANIFEST_MISMATCH*') {
    throw "La verificación no rechazó el checksum alterado: $($negative.Output)"
  }
  if ((Get-LedgerState) -ne $tampered) {
    throw 'El verificador cambió el ledger o los datos al detectar la discrepancia.'
  }
  Write-Host 'Verificación negativa: discrepancia rechazada sin cambios: PASS'
}
finally {
  Set-LedgerChecksum ([string]$Target.sha256)
}

if ((Get-LedgerState) -ne $before) { throw 'No se restauró exactamente el estado original del ledger.' }
$restored = Invoke-ExistingInstall
if ($restored.ExitCode -ne 0) { throw "Verificación tras restaurar el checksum falló: $($restored.Output)" }
Write-Host 'Ledger restaurado y verificado: PASS'
