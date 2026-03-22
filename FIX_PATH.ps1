# --- COMANDOS PARA ARREGLAR EL PATH EN WINDOWS ---

# 1. Ver qué hay en el PATH (limpio por líneas para que sea legible)
# Ejecuta esto en PowerShell:
# ($env:PATH).Split(';')

# 2. Script para eliminar duplicados automáticamente
# Copia y pega esto en una terminal de PowerShell como ADMINISTRADOR:

$oldPath = [Environment]::GetEnvironmentVariable("Path", "User")
$pathList = $oldPath.Split(';', [System.StringSplitOptions]::RemoveEmptyEntries)
$newPathList = $pathList | Select-Object -Unique
$newPath = $newPathList -join ';'

if ($newPath.Length -lt 2047) {
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Write-Host "✅ PATH de Usuario optimizado. Tamaño actual: $($newPath.Length) caracteres." -ForegroundColor Green
} else {
    Write-Host "⚠ El PATH sigue siendo demasiado grande ($($newPath.Length)). Tenés que borrar carpetas manualmente." -ForegroundColor Yellow
}

# 3. CONSEJO: Si tenés muchas rutas de programas viejos, borralas.
# Los instaladores a veces repiten rutas como C:\Users\ochoa\AppData\Local\Microsoft\WindowsApps 4 o 5 veces.
