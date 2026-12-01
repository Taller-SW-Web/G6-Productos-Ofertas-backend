#requires -Version 5.1
[CmdletBinding()]
param([int]$Intentos = 90)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $raiz '.env'
$compose = Join-Path $raiz 'docker-compose.yml'
if (-not (Test-Path -LiteralPath $envPath)) {
  throw 'Primero ejecuta .\scripts\Inicializar-G6Bus.ps1 y acepta las licencias.'
}
$envText = Get-Content -LiteralPath $envPath -Raw
if ($envText -notmatch '(?m)^ACCEPT_EULA=Y\s*$') { throw 'ACCEPT_EULA no esta aceptada.' }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Instala e inicia Docker Desktop con WSL2.' }
& docker info --format '{{.ServerVersion}}' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Docker Engine no esta disponible.' }
& docker compose --env-file $envPath -f $compose config --quiet
if ($LASTEXITCODE -ne 0) { throw 'La configuracion docker compose no es valida.' }
& docker compose --env-file $envPath -f $compose up -d
if ($LASTEXITCODE -ne 0) { throw 'Falló docker compose up.' }
Write-Host 'Consultando health HTTP local (127.0.0.1:5300)...'
$salud = $false
for ($i=0; $i -lt $Intentos; $i++) {
  try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:5300/health' -UseBasicParsing -TimeoutSec 3
    if ($resp.StatusCode -eq 200) { $salud=$true; break }
  } catch { }
  Start-Sleep -Seconds 2
}
if (-not $salud) {
  & docker compose --env-file $envPath -f $compose logs --tail 70 emulator
  throw 'No se obtuvo HTTP 200 de /health. Inspecciona los logs de ambos contenedores.'
}
Write-Host 'OK: emulador activo. AMQP en localhost:5672, health en localhost:5300.'
& docker compose --env-file $envPath -f $compose ps
