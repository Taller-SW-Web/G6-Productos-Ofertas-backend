#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$raiz=Split-Path -Parent $PSScriptRoot
$envPath=Join-Path $raiz '.env'
if (-not (Test-Path $envPath)) { throw 'Falta .env' }
& docker compose --env-file $envPath -f (Join-Path $raiz 'docker-compose.yml') down
if ($LASTEXITCODE -ne 0) { throw 'No se pudo detener el bus local.' }
Write-Host 'Bus local detenido. No se altero Azure ni PostgreSQL de G6.'
