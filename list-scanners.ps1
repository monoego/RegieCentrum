# list-scanners.ps1 — Geeft alle WIA devices terug als JSON (alle types)

$ErrorActionPreference = "Stop"

try {
  $wia = New-Object -ComObject WIA.DeviceManager
} catch {
  Write-Output (ConvertTo-Json @{ ok = $false; error = "WIA niet beschikbaar: $_" } -Compress)
  exit 1
}

$result = @()

try {
  foreach ($info in $wia.DeviceInfos) {
    $name = ""
    $type = 0
    foreach ($p in $info.Properties) {
      if ($p.PropertyID -eq 7) { $name = $p.Value }
      if ($p.PropertyID -eq 3) { $type = $p.Value }
    }

    # Detecteer ADF en duplex-ondersteuning door het apparaat te verbinden
    # WIA_DPS_DOCUMENT_HANDLING_CAPABILITIES (3086): bit 1=flatbed, bit 2=feeder(ADF), bit 4=duplex
    $hasAdf    = $false
    $hasDuplex = $false
    try {
      $dev = $info.Connect()
      foreach ($dp in $dev.Properties) {
        if ($dp.PropertyID -eq 3086) {
          $caps = [int]$dp.Value
          $hasAdf    = ($caps -band 2) -ne 0
          $hasDuplex = ($caps -band 4) -ne 0
        }
      }
    } catch {}

    # Neem ALLES mee — geen filter
    $result += @{ id = $info.DeviceID; name = $name; type = $type; hasAdf = $hasAdf; hasDuplex = $hasDuplex }
  }
} catch {
  Write-Output (ConvertTo-Json @{ ok = $false; error = "Fout: $_" } -Compress)
  exit 1
}

Write-Output (ConvertTo-Json $result -Compress)