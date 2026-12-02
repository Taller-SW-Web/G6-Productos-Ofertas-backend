#requires -Version 7.0
<#
Crea una base PostgreSQL 17 local y descartable con los ocho esquemas G6.
No acepta URL de conexión ni ejecuta SQL fuera del contenedor Docker local.
- SoloGenerar: genera SQL/manifiesto desde checkouts locales sin modificar Docker.
- Recrear: elimina únicamente el contenedor con la etiqueta de este kit.
#>
[CmdletBinding()]
param(
  [string]$DocsPath = '',
  [string]$BackendPath = '',
  [string]$ContainerName = 'g6-pg17-local',
  [ValidateRange(1024,65535)][int]$Puerto = 54329,
  [switch]$SoloGenerar,
  [switch]$SinSeed,
  [switch]$Recrear
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Base = $PSScriptRoot
$Out = Join-Path $Base 'salida'
New-Item -ItemType Directory -Path $Out -Force | Out-Null

function Assert-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Falta el programa '$Name' (instalarlo antes de ejecutar)."
  }
}

function Get-Checkout([string]$Name,[string]$Provided,[string]$Url,[switch]$AllowDirty) {
  $dir = if ($Provided) { (Resolve-Path $Provided -ErrorAction Stop).Path }
         else { Join-Path (Join-Path $Base 'fuentes') $Name }
  if (-not (Test-Path $dir)) {
    Assert-Command 'git'
    New-Item -ItemType Directory -Path (Split-Path $dir -Parent) -Force | Out-Null
    Write-Host "Clonando $Name desde master ..."
    git clone --quiet --depth 1 --branch master --single-branch $Url $dir
    if ($LASTEXITCODE -ne 0) { throw "Fallo git clone $Name" }
  }
  Assert-Command 'git'
  $head = (git -C $dir rev-parse HEAD 2>$null).Trim()
  if ($LASTEXITCODE -ne 0) { throw "No es un checkout Git valido: $dir" }
  $origin = (git -C $dir remote get-url origin 2>$null).Trim()
  if ($LASTEXITCODE -ne 0 -or $origin -ne $Url) { throw "El checkout $Name no usa el repositorio esperado: $Url" }
  $dirty = @(git -C $dir status --porcelain)
  if ($LASTEXITCODE -ne 0 -or ($dirty.Count -gt 0 -and -not $AllowDirty)) {
    throw "Checkout $Name contiene cambios no confirmados: $dir. Usar un clon limpio."
  }
  Write-Host "$Name fuente: $head"
  return $dir
}

$BackendRoot = if ($BackendPath) { $BackendPath } else {
  $root = (git -C $Base rev-parse --show-toplevel 2>$null).Trim()
  if ($LASTEXITCODE -ne 0) { throw 'Ejecutar desde un checkout de Backend o indicar -BackendPath.' }
  $root
}
$Backend = Get-Checkout 'backend' $BackendRoot 'https://github.com/Taller-SW-Web/G6-Productos-Ofertas-backend.git' -AllowDirty
$Docs = Get-Checkout 'docs' $DocsPath 'https://github.com/Taller-SW-Web/G6-Productos-Ofertas-docs.git'

$python = Get-Command 'python' -ErrorAction SilentlyContinue
if (-not $python) { throw 'Se necesita Python 3.10+ (python.exe) para generar el SQL.' }
& $python.Source (Join-Path $Base 'herramientas/generar_sql_local.py') --docs $Docs --backend $Backend --kit $Base --out $Out
if ($LASTEXITCODE -ne 0) { throw 'Generacion SQL fallida: revisar fuentes y migraciones.' }
if ($SoloGenerar) {
  Write-Host "SQL generado en $Out. Docker no se inicio ni modifico."
  exit 0
}

Assert-Command 'docker'
if ($ContainerName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$') { throw 'Nombre de contenedor local invalido.' }

function Invoke-LocalSql([string]$File,[bool]$WithPassword) {
  if (-not (Test-Path $File)) { throw "Falta SQL: $File" }
  Write-Host "Ejecutando $(Split-Path $File -Leaf) ..."
  $dockerArgs = @('exec','-i',$ContainerName,'psql','-X','-q','-U','postgres','-d','g6_local','-v','ON_ERROR_STOP=1')
  if ($WithPassword) { $dockerArgs += @('-v', "local_password=$Password") }
  $content = [System.IO.File]::ReadAllText($File,[System.Text.Encoding]::UTF8)
  $content | docker @dockerArgs
  if ($LASTEXITCODE -ne 0) { throw "Ejecucion SQL fallida en $(Split-Path $File -Leaf). El contenedor queda para diagnostico." }
}

$nameFilter = 'name=^/' + $ContainerName + '$'
$existing = (docker ps -aq --filter $nameFilter | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Docker no esta disponible.' }
if ($existing) {
  $label = (docker inspect --format '{{ index .Config.Labels "org.g6.kit" }}' $ContainerName | Out-String).Trim()
  if ($label -ne 'db-local-h5') { throw "Existe un contenedor no gestionado por este kit: $ContainerName. ABORTAR." }
  if ($Recrear) {
    Write-Warning "-Recrear eliminara exclusivamente el contenedor etiquetado $ContainerName y todos sus datos."
    docker rm -f $ContainerName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No fue posible recrear el contenedor local.' }
  } else {
    $image = (docker inspect --format '{{.Config.Image}}' $ContainerName | Out-String).Trim()
    if ($image -ne 'postgres:17.11') { throw "La imagen existente no coincide con postgres:17.11: $image" }
    $hostIp = (docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostIp}}' $ContainerName | Out-String).Trim()
    if ($hostIp -ne '127.0.0.1') { throw 'El contenedor existente no esta limitado a 127.0.0.1.' }
    docker start $ContainerName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No fue posible iniciar el contenedor local existente.' }
    $ready = $false
    for ($i=0;$i -lt 60;$i++) {
      $probe = (docker exec $ContainerName psql -X -U postgres -d g6_local -Atc 'SELECT current_database()' 2>$null | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $probe -eq 'g6_local') { $ready=$true; break }
      Start-Sleep -Milliseconds 800
    }
    if (-not $ready) { throw 'La base existente no alcanzo readiness SQL.' }
    Invoke-LocalSql (Join-Path $Out 'g6_verificar_h5_local.sql') $false
    $seeded = (docker exec $ContainerName psql -X -U postgres -d g6_local -Atc 'SELECT count(*) FROM catalog.products' 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo inspeccionar el estado del seed existente.' }
    if (-not $SinSeed -and $seeded -eq '0') {
      Invoke-LocalSql (Join-Path $Base 'sql/seed_demo.sql') $false
      Invoke-LocalSql (Join-Path $Base 'sql/validar_seed_demo.sql') $false
    } elseif ($seeded -ne '0') {
      Invoke-LocalSql (Join-Path $Base 'sql/validar_seed_demo.sql') $false
    }
    Write-Host 'La base existente paso validacion; no se duplicaron filas.'
    exit 0
  }
}

$bytes = [byte[]]::new(24)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$Password = [Convert]::ToBase64String($bytes).Replace('/','_').Replace('+','-').TrimEnd('=')

Write-Host 'Creando PostgreSQL 17.11 SOLO en 127.0.0.1 ...'
docker run -d --name $ContainerName --label 'org.g6.kit=db-local-h5' -e "POSTGRES_PASSWORD=$Password" -e 'POSTGRES_DB=g6_local' -e 'PGDATABASE=g6_local' -p "127.0.0.1:$($Puerto):5432" 'postgres:17.11' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'No se pudo iniciar el contenedor postgres:17.11.' }
$ready = $false
for ($i=0;$i -lt 60;$i++) {
  $probe = (docker exec $ContainerName psql -X -U postgres -d g6_local -Atc 'SELECT current_database()' 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -eq 0 -and $probe -eq 'g6_local') { $ready=$true; break }
  Start-Sleep -Milliseconds 800
}
if (-not $ready) { throw 'PostgreSQL local no alcanzo readiness SQL; inspeccionar docker logs.' }

Invoke-LocalSql (Join-Path $Out 'g6_esquema_h5_local.sql') $false
Invoke-LocalSql (Join-Path $Base 'sql/90_permisos_locales.sql') $true
Invoke-LocalSql (Join-Path $Out 'g6_verificar_h5_local.sql') $false
if (-not $SinSeed) {
  Invoke-LocalSql (Join-Path $Base 'sql/seed_demo.sql') $false
  Invoke-LocalSql (Join-Path $Base 'sql/validar_seed_demo.sql') $false
}

$localConfig = @'
# SOLO DESARROLLO LOCAL / NO COMPARTIR / NO COMMIT
$env:PGHOST = '127.0.0.1'
$env:PGPORT = '__PORT__'
$env:PGDATABASE = 'g6_local'
$env:PGSSLMODE = 'disable'
$env:PGPASSWORD = '__PASSWORD__'
# Cambiar PGUSER segun microservicio:
$env:PGUSER = 'catalog_dev_login'
'@
$localConfig = $localConfig.Replace('__PORT__',[string]$Puerto).Replace('__PASSWORD__',$Password)
[System.IO.File]::WriteAllText((Join-Path $Out 'conexion_local_privada.ps1'),$localConfig,[System.Text.Encoding]::UTF8)
$summary = docker exec $ContainerName psql -X -U postgres -d g6_local -Atc "SELECT 'esquemas='||(SELECT count(*) FROM pg_namespace WHERE nspname IN ('taxonomy','catalog','pricing','price_audit','promotions','combos','inventory','bulk'))||'; tablas='||(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('taxonomy','catalog','pricing','price_audit','promotions','combos','inventory','bulk') AND c.relkind IN ('r','p'))||'; ejemplos_producto='||(SELECT count(*) FROM catalog.products)"
if ($LASTEXITCODE -ne 0) { throw 'No se pudo obtener el resumen de la base instalada.' }
Write-Host $summary
Write-Host "Base local instalada. Conexion privada: $Out\conexion_local_privada.ps1"
Write-Host 'Auth y Storage gestionados de Supabase no se replican ni se activan.'
if ($SinSeed) { Write-Host 'SinSeed: base creada sin datos comerciales.' }
