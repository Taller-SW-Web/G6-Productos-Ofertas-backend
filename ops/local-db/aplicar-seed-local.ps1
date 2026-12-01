#requires -Version 7.0
<# Seed H5 en un contenedor ya creado por el kit. Solo lectura del contenedor hasta ejecutar seed local. #>
[CmdletBinding()]
param([string]$ContainerName = 'g6-pg17-local')
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Se requiere Docker Desktop activo' }
$label=(docker inspect --format '{{ index .Config.Labels "org.g6.kit" }}' $ContainerName 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $label -ne 'db-local-h5') {
 throw 'Contenedor no identificado como base local G6 de este kit; operación bloqueada'
}
$exists=(docker exec $ContainerName psql -X -U postgres -d g6_local -tAc 'SELECT current_database()' 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $exists -ne 'g6_local') {
 throw 'No existe la base g6_local en el contenedor; operación bloqueada'
}
function Run-Sql([string]$file) {
  if (-not (Test-Path $file)) { throw "Falta: $file" }
  $source=[System.IO.File]::ReadAllText($file,[System.Text.Encoding]::UTF8)
  $source | docker exec -i $ContainerName psql -X -v ON_ERROR_STOP=1 -U postgres -d g6_local
  if ($LASTEXITCODE -ne 0) { throw "SQL falló: $file. No ejecutar de nuevo sin diagnosticar" }
}
Run-Sql (Join-Path $PSScriptRoot 'sql/seed_demo.sql')
Run-Sql (Join-Path $PSScriptRoot 'sql/validar_seed_demo.sql')
Write-Host 'Seed demo local aplicado. Esquemas de negocio y datos sintéticos disponibles.'
