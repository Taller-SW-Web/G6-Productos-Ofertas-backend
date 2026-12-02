#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$envPath=Join-Path $raiz '.env'
if (-not (Test-Path $envPath)) { throw 'Falta .env: Inicializar-G6Bus.ps1' }
& docker compose --env-file $envPath -f (Join-Path $raiz 'docker-compose.yml') ps
try {
 $resp=Invoke-WebRequest -Uri 'http://127.0.0.1:5300/health' -UseBasicParsing -TimeoutSec 5
 Write-Host "Health HTTP: $($resp.StatusCode)"
} catch { Write-Warning "Health no disponible: $($_.Exception.Message)" }
