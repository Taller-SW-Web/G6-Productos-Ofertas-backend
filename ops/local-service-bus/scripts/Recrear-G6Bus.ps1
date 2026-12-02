#requires -Version 5.1
[CmdletBinding()]
param([switch]$ConfirmarBorrado)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $ConfirmarBorrado) { throw 'La recreacion descarta mensajes locales. Repite con -ConfirmarBorrado.' }
$raiz=Split-Path -Parent $PSScriptRoot
$envPath=Join-Path $raiz '.env'
if (-not (Test-Path $envPath)) { throw 'Falta .env' }
& docker compose --env-file $envPath -f (Join-Path $raiz 'docker-compose.yml') down --remove-orphans
if ($LASTEXITCODE -ne 0) { throw 'No se pudo retirar el entorno actual.' }
& (Join-Path $PSScriptRoot 'Iniciar-G6Bus.ps1')
if (-not $?) { throw 'No se pudo iniciar de nuevo el entorno.' }
