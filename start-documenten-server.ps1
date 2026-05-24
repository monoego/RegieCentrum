$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$localNode = Join-Path $PSScriptRoot "runtime\node.exe"
$node = if (Test-Path -LiteralPath $localNode) { $localNode } else { "node" }

Write-Host "Documenten Regiecentrum wordt gestart..."
Write-Host ""
Write-Host "Open vanaf deze pc: http://localhost:4173"
Write-Host "Open vanaf andere apparaten: http://SERVER-IP:4173"
Write-Host ""
& $node server.js
