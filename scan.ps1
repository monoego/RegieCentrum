# scan.ps1 — WIA scanner brug voor Documenten Regiecentrum
param(
  [string]$DeviceId = "",
  [string]$Source   = "Flatbed",
  [string]$OutPath  = "",
  [int]   $Dpi      = 300,
  [switch]$Duplex
)

Set-StrictMode -Off
$ErrorActionPreference = "Stop"

function Fail($msg) {
  Write-Output (ConvertTo-Json @{ ok = $false; error = $msg } -Compress)
  exit 1
}

try { Add-Type -AssemblyName System.Drawing | Out-Null } catch { Fail "System.Drawing niet beschikbaar: $_" }
if (-not $OutPath) { Fail "Geen uitvoerpad opgegeven (-OutPath)." }

try { $wia = New-Object -ComObject WIA.DeviceManager } catch { Fail "WIA niet beschikbaar: $_" }

# ── Apparaat verbinden ──
$device = $null
foreach ($info in $wia.DeviceInfos) {
  $infoId = $info.DeviceID
  # Verbind als DeviceId leeg is (eerste beschikbare) of als ID overeenkomt
  if ($DeviceId -eq "" -or $infoId -eq $DeviceId) {
    try {
      $device = $info.Connect()
      break
    } catch {
      Fail "Verbinding met scanner mislukt: $_"
    }
  }
}

if ($null -eq $device) {
  # Geef beschikbare IDs terug in foutmelding voor diagnose
  $ids = @()
  foreach ($info in $wia.DeviceInfos) { $ids += $info.DeviceID }
  Fail "Scanner niet gevonden. Gezocht: '$DeviceId'. Beschikbaar: $($ids -join ', ')"
}

# ── Scan item ophalen ──
$item = $null
foreach ($i in $device.Items) { $item = $i; break }
if ($null -eq $item) { Fail "Geen scan-item op dit apparaat." }

# ── Bron instellen (Flatbed=1, ADF=2) ──
$sourceId = if ($Source -eq "ADF") { 2 } else { 1 }
foreach ($p in $item.Properties) {
  if ($p.PropertyID -eq 3088) { try { $p.Value = $sourceId } catch {} }
}

# ── Dubbelzijdig (duplex) instellen — alleen bij ADF ──
# WIA property 3096 = WIA_DPS_DOCUMENT_HANDLING_SELECT
# Waarden: 1=Flatbed, 2=Feeder, 4=Duplex (combineer met Feeder: 2+4=6)
if ($Source -eq "ADF") {
  $duplexVal = if ($Duplex) { 6 } else { 2 }
  foreach ($p in $item.Properties) {
    if ($p.PropertyID -eq 3088) { try { $p.Value = $sourceId } catch {} }
    if ($p.PropertyID -eq 3096) { try { $p.Value = $duplexVal } catch {} }
  }
}

# ── Resolutie en kleur instellen ──
foreach ($p in $item.Properties) {
  try {
    if ($p.PropertyID -eq 6147) { $p.Value = $Dpi }  # horizontale dpi
    if ($p.PropertyID -eq 6148) { $p.Value = $Dpi }  # verticale dpi
    if ($p.PropertyID -eq 4103) { $p.Value = 2     }  # kleur
  } catch {}
}

# ── Scannen ──
$tempBase = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), [System.IO.Path]::GetRandomFileName())
$pages = @()
$BMP_GUID = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}"

if ($Source -eq "ADF") {
  $pageNum = 0
  while ($true) {
    try { $image = $item.Transfer($BMP_GUID) } catch { break }
    $pageNum++
    $tmp = "${tempBase}_p${pageNum}.bmp"
    $image.SaveFile($tmp)
    $pages += $tmp
  }
  if ($pages.Count -eq 0) { Fail "ADF heeft geen pagina's gescand (invoerlade leeg?)." }
} else {
  try { $image = $item.Transfer($BMP_GUID) } catch { Fail "Scannen mislukt: $_" }
  $tmp = "${tempBase}_p1.bmp"
  $image.SaveFile($tmp)
  $pages += $tmp
}

# ── BMP → JPEG bytes ──
function BmpToJpeg($path) {
  $bmp = [System.Drawing.Image]::FromFile($path)
  $ms  = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Jpeg)
  $bmp.Dispose()
  $b = $ms.ToArray(); $ms.Dispose()
  return ,$b
}

# ── Minimale PDF bouwen ──
function BuildPdf($jpegList, $outPath) {
  $buf = New-Object System.IO.MemoryStream

  function W($s) {
    $b = [System.Text.Encoding]::Latin1.GetBytes($s)
    $buf.Write($b, 0, $b.Length)
  }

  W "%PDF-1.4`n"
  $xrefs = @(); $objNum = 1; $pageObjs = @()

  foreach ($jpeg in $jpegList) {
    $ms2 = New-Object System.IO.MemoryStream(,$jpeg)
    $img = [System.Drawing.Image]::FromStream($ms2)
    $w = $img.Width; $h = $img.Height
    $img.Dispose(); $ms2.Dispose()

    $ptW = 595.0; $ptH = 842.0
    $scale = [Math]::Min($ptW / $w, $ptH / $h)
    $iw = [int]($w * $scale); $ih = [int]($h * $scale)
    $ox = [int](($ptW - $iw) / 2); $oy = [int](($ptH - $ih) / 2)

    # Image object
    $xrefs += $buf.Position; $imgN = $objNum; $objNum++
    W "$imgN 0 obj`n<< /Type /XObject /Subtype /Image /Width $w /Height $h /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length $($jpeg.Length) >>`nstream`n"
    $buf.Write($jpeg, 0, $jpeg.Length)
    W "`nendstream`nendobj`n"

    # Content stream
    $xrefs += $buf.Position; $contN = $objNum; $objNum++
    $cs = [System.Text.Encoding]::Latin1.GetBytes("q $iw 0 0 $ih $ox $oy cm /Im$imgN Do Q")
    W "$contN 0 obj`n<< /Length $($cs.Length) >>`nstream`n"
    $buf.Write($cs, 0, $cs.Length)
    W "`nendstream`nendobj`n"

    $pageObjs += @{ n = $objNum; imgN = $imgN; contN = $contN }
    $objNum++
  }

  # Pages
  $xrefs += $buf.Position; $pagesN = $objNum; $objNum++
  $kids = ($pageObjs | ForEach-Object { "$($_.n) 0 R" }) -join " "
  W "$pagesN 0 obj`n<< /Type /Pages /Count $($pageObjs.Count) /Kids [$kids] >>`nendobj`n"

  # Page objects
  foreach ($pg in $pageObjs) {
    $xrefs += $buf.Position
    W "$($pg.n) 0 obj`n<< /Type /Page /Parent $pagesN 0 R /MediaBox [0 0 595 842] /Contents $($pg.contN) 0 R /Resources << /XObject << /Im$($pg.imgN) $($pg.imgN) 0 R >> >> >>`nendobj`n"
  }

  # Catalog
  $xrefs += $buf.Position; $catN = $objNum; $objNum++
  W "$catN 0 obj`n<< /Type /Catalog /Pages $pagesN 0 R >>`nendobj`n"

  $xrefPos = $buf.Position
  W "xref`n0 $objNum`n0000000000 65535 f `n"
  foreach ($x in $xrefs) { W ("{0:D10} 00000 n `n" -f $x) }
  W "trailer`n<< /Size $objNum /Root $catN 0 R >>`nstartxref`n$xrefPos`n%%EOF`n"

  [System.IO.File]::WriteAllBytes($outPath, $buf.ToArray())
  $buf.Dispose()
}

$jpegList = @()
foreach ($bmp in $pages) { $jpegList += BmpToJpeg $bmp }

try { BuildPdf $jpegList $OutPath } catch { Fail "PDF bouwen mislukt: $_" }

foreach ($bmp in $pages) { try { Remove-Item $bmp -Force } catch {} }

Write-Output (ConvertTo-Json @{ ok = $true; path = $OutPath; pages = $pages.Count } -Compress)
