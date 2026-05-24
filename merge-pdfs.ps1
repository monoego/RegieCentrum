# merge-pdfs.ps1 — Voeg meerdere PDF-bestanden samen voor Documenten Regiecentrum
# Gebruik: powershell -File merge-pdfs.ps1 -InputFiles "a.pdf|b.pdf|c.pdf" -OutPath "result.pdf" [-Interleave] [-FrontPages N]
#
# -Interleave: voorkanten + achterkanten afwisselen (voor software-duplex)
# -FrontPages: aantal voorkant-pagina's (rest zijn achterkanten, omgekeerd)

param(
  [string]$InputFiles = "",   # pipe-separated lijst van PDF-paden
  [string]$OutPath    = "",
  [switch]$Interleave,
  [int]   $FrontPages = 0
)

Set-StrictMode -Off
$ErrorActionPreference = "Stop"

function Fail($msg) {
  Write-Output (ConvertTo-Json @{ ok = $false; error = $msg } -Compress)
  exit 1
}

try { Add-Type -AssemblyName System.Drawing | Out-Null } catch { Fail "System.Drawing niet beschikbaar: $_" }

if (-not $OutPath)    { Fail "Geen uitvoerpad opgegeven (-OutPath)." }
if (-not $InputFiles) { Fail "Geen invoerbestanden opgegeven (-InputFiles)." }

$files = $InputFiles -split '\|' | Where-Object { $_ -ne "" }
if ($files.Count -eq 0) { Fail "Geen geldige invoerbestanden." }

# ── Converteer elke PDF-pagina naar JPEG via System.Drawing ──
# System.Drawing kan GIF/PNG/JPEG/BMP lezen maar geen PDF direct.
# Gebruik WIA Image om PDF-pagina's te rasteren — indien beschikbaar.
# Fallback: gebruik GhostScript als dat beschikbaar is.
# Eenvoudigste aanpak: we behandelen elke "PDF" als afbeelding via WIA.

# Probeer PDF te rasteren via WIA FileSystemImage
function PdfToJpegs($pdfPath) {
  $jpegs = @()
  
  # Probeer WIA Document Imaging (werkt op WIA-enabled systemen)
  try {
    $wiaImg = New-Object -ComObject WIA.ImageFile
    $wiaImg.LoadFile($pdfPath)
    # WIA kan soms PDF lezen — probeer eerste pagina
    $wiaDev = New-Object -ComObject WIA.ImageProcess
    $wiaDev.Filters.Add($wiaDev.FilterInfos.Item("Convert").FilterID)
    $wiaDev.Filters.Item(1).Properties.Item("FormatID").Value = "{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}" # JPEG
    $result = $wiaDev.Apply($wiaImg)
    $ms = New-Object System.IO.MemoryStream
    $ms.Write($result.FileData.BinaryData, 0, $result.FileData.BinaryData.Length)
    $jpegs += ,$ms.ToArray()
    $ms.Dispose()
    return $jpegs
  } catch {}
  
  # Fallback: probeer het bestand als afbeelding te laden (werkt als het eigenlijk een TIFF/BMP is)
  try {
    $img = [System.Drawing.Image]::FromFile($pdfPath)
    $pages = if ($img.GetFrameCount([System.Drawing.Imaging.FrameDimension]::Page) -gt 0) `
             { $img.GetFrameCount([System.Drawing.Imaging.FrameDimension]::Page) } else { 1 }
    for ($p = 0; $p -lt $pages; $p++) {
      try { $img.SelectActiveFrame([System.Drawing.Imaging.FrameDimension]::Page, $p) } catch {}
      $ms = New-Object System.IO.MemoryStream
      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Jpeg)
      $jpegs += ,$ms.ToArray()
      $ms.Dispose()
    }
    $img.Dispose()
    return $jpegs
  } catch {}
  
  return $jpegs
}

# ── Bouw PDF van JPEG-lijst (identiek aan scan.ps1) ──
function BuildPdf($jpegList, $outPath) {
  $buf = New-Object System.IO.MemoryStream
  function W($s) { $b = [System.Text.Encoding]::Latin1.GetBytes($s); $buf.Write($b, 0, $b.Length) }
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

    $xrefs += $buf.Position; $imgN = $objNum; $objNum++
    W "$imgN 0 obj`n<< /Type /XObject /Subtype /Image /Width $w /Height $h /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length $($jpeg.Length) >>`nstream`n"
    $buf.Write($jpeg, 0, $jpeg.Length)
    W "`nendstream`nendobj`n"

    $xrefs += $buf.Position; $contN = $objNum; $objNum++
    $cs = [System.Text.Encoding]::Latin1.GetBytes("q $iw 0 0 $ih $ox $oy cm /Im$imgN Do Q")
    W "$contN 0 obj`n<< /Length $($cs.Length) >>`nstream`n"
    $buf.Write($cs, 0, $cs.Length)
    W "`nendstream`nendobj`n"

    $pageObjs += @{ n = $objNum; imgN = $imgN; contN = $contN }
    $objNum++
  }

  $xrefs += $buf.Position; $pagesN = $objNum; $objNum++
  $kids = ($pageObjs | ForEach-Object { "$($_.n) 0 R" }) -join " "
  W "$pagesN 0 obj`n<< /Type /Pages /Count $($pageObjs.Count) /Kids [$kids] >>`nendobj`n"

  foreach ($pg in $pageObjs) {
    $xrefs += $buf.Position
    W "$($pg.n) 0 obj`n<< /Type /Page /Parent $pagesN 0 R /MediaBox [0 0 595 842] /Contents $($pg.contN) 0 R /Resources << /XObject << /Im$($pg.imgN) $($pg.imgN) 0 R >> >> >>`nendobj`n"
  }

  $xrefs += $buf.Position; $catN = $objNum; $objNum++
  W "$catN 0 obj`n<< /Type /Catalog /Pages $pagesN 0 R >>`nendobj`n"

  $xrefPos = $buf.Position
  W "xref`n0 $objNum`n0000000000 65535 f `n"
  foreach ($x in $xrefs) { W ("{0:D10} 00000 n `n" -f $x) }
  W "trailer`n<< /Size $objNum /Root $catN 0 R >>`nstartxref`n$xrefPos`n%%EOF`n"

  [System.IO.File]::WriteAllBytes($outPath, $buf.ToArray())
  $buf.Dispose()
}

# ── Hoofd: verzamel alle JPEG-pagina's ──
$allJpegs = @()
foreach ($file in $files) {
  if (-not (Test-Path $file)) { Fail "Bestand niet gevonden: $file" }
  $jpegs = PdfToJpegs $file
  if ($jpegs.Count -eq 0) { Fail "Kon geen pagina's lezen uit: $file" }
  $allJpegs += $jpegs
}

if ($allJpegs.Count -eq 0) { Fail "Geen pagina's gevonden in de invoerbestanden." }

# ── Interleave als gevraagd ──
if ($Interleave -and $FrontPages -gt 0) {
  $front = $allJpegs[0..($FrontPages - 1)]
  $back  = if ($allJpegs.Count -gt $FrontPages) { 
    [Array]::Reverse($allJpegs[$FrontPages..($allJpegs.Count - 1)])
    $allJpegs[$FrontPages..($allJpegs.Count - 1)]
  } else { @() }
  
  # Draai achterkanten om
  [Array]::Reverse($back)
  
  $interleaved = @()
  $maxLen = [Math]::Max($front.Count, $back.Count)
  for ($i = 0; $i -lt $maxLen; $i++) {
    if ($i -lt $front.Count) { $interleaved += ,$front[$i] }
    if ($i -lt $back.Count)  { $interleaved += ,$back[$i] }
  }
  $allJpegs = $interleaved
}

try { BuildPdf $allJpegs $OutPath } catch { Fail "PDF bouwen mislukt: $_" }

Write-Output (ConvertTo-Json @{ ok = $true; path = $OutPath; pages = $allJpegs.Count } -Compress)
