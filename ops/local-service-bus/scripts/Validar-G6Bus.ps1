#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$raiz=Split-Path -Parent $PSScriptRoot
$config=Get-Content (Join-Path $raiz 'config/Config.json') -Raw | ConvertFrom-Json
$matriz=Get-Content (Join-Path $raiz 'manifest/g6-colas-19.json') -Raw | ConvertFrom-Json
$colas=@($config.UserConfig.Namespaces[0].Queues)
$esperadas=@($matriz.queues | ForEach-Object { $_.name })
if ($colas.Count -ne 19 -or $esperadas.Count -ne 19) { throw 'Cantidad de colas diferente a 19.' }
$reales = (@($colas | ForEach-Object { $_.Name } | Sort-Object) -join '|')
$esperados = (@($esperadas | Sort-Object) -join '|')
if ($reales -cne $esperados) { throw 'Los nombres de las colas no coinciden.' }
foreach ($cola in $colas) {
 if ($cola.Properties.DefaultMessageTimeToLive -ne 'PT1H' -or $cola.Properties.MaxDeliveryCount -ne 10 -or -not $cola.Properties.DeadLetteringOnMessageExpiration) {
   throw "Propiedades locales invalidas en $($cola.Name)"
 }
}
Write-Host 'OK: 19 nombres exactos, TTL local 1h, DLQ ON, maxDelivery 10.'
