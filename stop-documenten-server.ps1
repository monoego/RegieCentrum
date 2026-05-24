$ErrorActionPreference = "Stop"

$port = 4173
$connections = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue

if (-not $connections) {
  Write-Host "Geen Documenten Regiecentrum proces gevonden op poort $port."
  exit 0
}

$processIds = $connections | Select-Object -ExpandProperty OwningProcess -Unique

foreach ($processId in $processIds) {
  $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if ($process) {
    Write-Host "Stop proces $($process.ProcessName) met PID $processId op poort $port..."
    Stop-Process -Id $processId
  }
}

Write-Host "Documenten Regiecentrum is gestopt."
