#requires -Version 5.1
Write-Host 'Cadena de conexion EXCLUSIVA del emulador local:'
Write-Host 'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;'
Write-Host 'No usar esta cadena en Azure ni en NODE_ENV=production.'
