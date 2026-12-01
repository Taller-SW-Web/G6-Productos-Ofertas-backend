#requires -Version 5.1
[CmdletBinding()]
param([switch]$AceptarLicencias, [switch]$Forzar)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$destino = Join-Path $raiz '.env'
if ((Test-Path -LiteralPath $destino) -and (-not $Forzar)) {
  Write-Host "Ya existe $destino. No se reemplaza. Usa -Forzar solo si aceptas perder la configuracion anterior."
  exit 0
}
Write-Host 'Licencia del emulador: https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt'
Write-Host 'Licencia de SQL Server: https://go.microsoft.com/fwlink/?LinkId=746388'
if (-not $AceptarLicencias) {
  $respuesta = Read-Host 'Has leido y aceptas AMBAS licencias para uso local de desarrollo? Escribe SI'
  if ($respuesta -cne 'SI') { throw 'No se aceptaron las licencias; no se escribe .env.' }
}
# SQL Server exige 8+ caracteres, mayusculas, minusculas, numeros y simbolos.
$alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
  $bytes = New-Object byte[] 22
  $rng.GetBytes($bytes)
  $chars = foreach ($b in $bytes) { $alfabeto[[int]($b % $alfabeto.Length)] }
  $password = 'G6!x3' + (-join $chars)
} finally { $rng.Dispose() }
$contenido = @"
# Generado localmente; NO subir al repositorio.
ACCEPT_EULA=Y
MSSQL_SA_PASSWORD=$password
SQL_WAIT_INTERVAL=15
"@
[System.IO.File]::WriteAllText($destino, $contenido + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "OK: .env creado en $destino. Licencias aceptadas."
Write-Host 'El archivo guarda una clave local para SQL Server. No compartirlo ni subirlo a Git.'
