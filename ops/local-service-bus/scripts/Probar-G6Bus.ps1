#requires -Version 5.1
[CmdletBinding()]
param([switch]$TodasLasColas,[string]$Cola)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$smoke = Join-Path $raiz 'smoke'
if ($TodasLasColas -and $Cola) { throw 'Elige -TodasLasColas o -Cola, no ambos.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Instala Node.js 20 o superior.' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'Instala npm.' }
if (-not (Test-Path -LiteralPath (Join-Path $smoke 'node_modules/@azure/service-bus'))) {
  Write-Host 'Instalando dependencia @azure/service-bus 7.10.0 para pruebas (requiere internet la primera vez)...'
  & npm --prefix $smoke install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm install fallo.' }
}
$argumentos=@((Join-Path $smoke 'probar-colas.mjs'))
if ($TodasLasColas) { $argumentos+='--todas' }
if ($Cola) { $argumentos+=@('--cola',$Cola) }
& node @argumentos
if ($LASTEXITCODE -ne 0) { throw 'Prueba AMQP fallida.' }
