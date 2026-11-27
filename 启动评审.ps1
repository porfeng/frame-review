param([int]$Port = 8765)
& (Join-Path $PSScriptRoot 'scripts\start.ps1') -Port $Port
exit $LASTEXITCODE
