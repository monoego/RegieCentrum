param([string]$ImagePath)

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskG = ([System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation``1" })[0]

function Await($t, $rt) {
  $m    = $asTaskG.MakeGenericMethod($rt)
  $task = $m.Invoke($null, @($t))
  $task.Wait(-1) | Out-Null
  $task.Result
}

$null = [Windows.Storage.StorageFile,         Windows.Storage,          ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,         Windows.Foundation,       ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation,    ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language,      Windows.Foundation,       ContentType=WindowsRuntime]

$lang   = [Windows.Globalization.Language]::new("nl-NL")
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { exit 1 }

$file   = Await([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
$stream = Await($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec    = Await([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bmp    = Await($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$res    = Await($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])

$res.Text
