# tray.ps1 - Systray-icoontje voor Documenten Regiecentrum

Set-StrictMode -Off
$ErrorActionPreference = "SilentlyContinue"

# -- Configuratie --
$scriptDir  = if ($MyInvocation.MyCommand.Path) { Split-Path -Parent $MyInvocation.MyCommand.Path } else { $PSScriptRoot }
if (-not $scriptDir) { $scriptDir = Split-Path -Parent ([System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName) }
$serverPort = 4173

# Gebruik HTTPS als cert.pem en key.pem bestaan en geldig zijn, anders HTTP
function Get-ServerUrl {
    $certPath = Join-Path $scriptDir "cert.pem"
    $keyPath  = Join-Path $scriptDir "key.pem"
    if ((Test-Path $certPath) -and (Test-Path $keyPath)) {
        $c = Get-Content $certPath -Raw -ErrorAction SilentlyContinue
        $k = Get-Content $keyPath  -Raw -ErrorAction SilentlyContinue
        if ($c -match "-----BEGIN " -and $k -match "-----BEGIN ") {
            return "https://localhost:$serverPort"
        }
    }
    return "http://localhost:$serverPort"
}
$serverUrl = Get-ServerUrl
# APPDATA en TEMP zijn altijd schrijfbaar - Program Files is dat niet
$appDataDir = Join-Path $env:APPDATA "DocumentenRegiecentrum"
if (-not (Test-Path $appDataDir)) { New-Item -ItemType Directory -Path $appDataDir -Force | Out-Null }
$lockFile   = Join-Path $appDataDir ".tray.pid"
$logFile    = Join-Path $env:TEMP "tray.log"

function Log($msg) {
    try { "$(Get-Date -Format 'HH:mm:ss')  $msg" | Add-Content $logFile -Encoding UTF8 } catch {}
}

Log "=== Tray gestart (PID $PID) ==="
Log "scriptDir: $scriptDir"
Log "ApartmentState: $([System.Threading.Thread]::CurrentThread.ApartmentState)"

# -- STA vereist voor WinForms - herstart zichzelf indien nodig --
if ([System.Threading.Thread]::CurrentThread.ApartmentState -ne "STA") {
    Log "Niet STA - herstart met -STA"
    $me = $MyInvocation.MyCommand.Path
    if (-not $me) { Log "Kan scriptpad niet bepalen - gestopt"; exit 1 }
    $psi = New-Object System.Diagnostics.ProcessStartInfo "powershell.exe"
    $psi.Arguments  = "-STA -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$me`""
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.CreateNoWindow = $true
    [System.Diagnostics.Process]::Start($psi) | Out-Null
    exit
}

Log "STA OK - WinForms laden"

# -- Singleton: verlaat als er al een instantie actief is --
if (Test-Path $lockFile) {
    $existingPid = (Get-Content $lockFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($existingPid -match '^\d+$') {
        $existing = Get-Process -Id ([int]$existingPid) -ErrorAction SilentlyContinue
        if ($existing) {
            Log "Al actieve instantie (PID $existingPid) - afsluiten"
            exit
        }
    }
    Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Log "WinForms geladen"

# Schrijf eigen PID zodat server.js ons kan vinden
[System.IO.File]::WriteAllText($lockFile, $PID)

# -- Check of de server luistert op de poort --
function IsServerRunning {
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $ar  = $tcp.BeginConnect("127.0.0.1", $serverPort, $null, $null)
        $ok  = $ar.AsyncWaitHandle.WaitOne(1500)
        if ($ok) { try { $tcp.EndConnect($ar) } catch { $ok = $false } }
        $tcp.Close()
        return $ok
    } catch { return $false }
}

# -- Vind het server-process via netstat (alleen nodig voor Stop) --
function Get-ServerProcess {
    try {
        $lines = netstat -ano | Select-String ":$serverPort\s+\S+\s+LISTENING"
        if ($lines) {
            $line = if ($lines -is [array]) { $lines[0].ToString() } else { $lines.ToString() }
            if ($line -match '(\d+)\s*$') {
                return Get-Process -Id ([int]$Matches[1]) -ErrorAction Stop
            }
        }
    } catch {}
    return $null
}

function Stop-Server {
    $proc = Get-ServerProcess
    if ($proc) { $proc | Stop-Process -Force; Start-Sleep -Milliseconds 600 }
}

# -- Server starten: altijd runtime\node.exe gebruiken als het bestaat --
function Start-Server {
    $exePath  = Join-Path $scriptDir "DocumentenRegiecentrum.exe"
    $nodeExe  = Join-Path $scriptDir "runtime\node.exe"
    $serverJs = Join-Path $scriptDir "server.js"

    if (Test-Path $exePath) {
        Log "Server starten via exe: $exePath"
        Start-Process $exePath -WorkingDirectory $scriptDir -WindowStyle Hidden
    } elseif (Test-Path $nodeExe) {
        Log "Server starten via runtime\node.exe"
        Start-Process $nodeExe -ArgumentList "`"$serverJs`"" -WorkingDirectory $scriptDir -WindowStyle Hidden
    } else {
        Log "Server starten via node (PATH)"
        Start-Process "node" -ArgumentList "`"$serverJs`"" -WorkingDirectory $scriptDir -WindowStyle Hidden
    }
}

function Restart-Server {
    Stop-Server
    Start-Server
    # Wacht tot de server luistert (max 8 seconden)
    $waited = 0
    while (-not (IsServerRunning) -and $waited -lt 8000) {
        Start-Sleep -Milliseconds 500
        $waited += 500
    }
    Log "Server na herstart: running=$(IsServerRunning) (gewacht: ${waited}ms)"
    UpdateTray
}

function Open-InBrowser {
    $url = Get-ServerUrl   # herbereken bij elke open-actie (HTTPS kan na herstart beschikbaar zijn)
    Log "Browser openen: $url"
    Start-Process $url
}

# -- Icoontje --
$script:iconBitmaps = @()

function New-TrayIcon($running) {
    $candidates = @(
        (Join-Path $scriptDir "favicon.ico"),
        (Join-Path $scriptDir "public\favicon.ico")
    )
    foreach ($icoPath in $candidates) {
        if (Test-Path $icoPath) {
            try {
                $icon = [System.Drawing.Icon]::new($icoPath, 16, 16)
                Log "Icoon geladen: $icoPath"
                return $icon
            } catch { Log "Icoon laden mislukt: $icoPath - $_" }
        }
    }
    # Fallback: gekleurde cirkel
    try {
        $bmp   = New-Object System.Drawing.Bitmap 16, 16
        $g     = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $color = if ($running) { [System.Drawing.Color]::ForestGreen } else { [System.Drawing.Color]::Gray }
        $brush = New-Object System.Drawing.SolidBrush $color
        $g.FillEllipse($brush, 1, 1, 13, 13)
        $brush.Dispose(); $g.Dispose()
        $hIcon = $bmp.GetHicon()
        $script:iconBitmaps += $bmp
        Log "Fallback cirkel-icoon gemaakt"
        return [System.Drawing.Icon]::FromHandle($hIcon)
    } catch { Log "Fallback icoon mislukt: $_"; return $null }
}

# -- Context menu --
Log "Context menu aanmaken"
$contextMenu = New-Object System.Windows.Forms.ContextMenuStrip
$miTitle     = $contextMenu.Items.Add("Documenten Regiecentrum")
$miTitle.Enabled = $false
$contextMenu.Items.Add("-") | Out-Null
$miOpen    = $contextMenu.Items.Add("Openen in browser")
$contextMenu.Items.Add("-") | Out-Null
$miRestart = $contextMenu.Items.Add("Server herstarten")
$miStop    = $contextMenu.Items.Add("Server stoppen")
$contextMenu.Items.Add("-") | Out-Null
$miExit    = $contextMenu.Items.Add("Afsluiten")

# -- Tray icon --
Log "NotifyIcon aanmaken"
$trayIcon = New-Object System.Windows.Forms.NotifyIcon
$trayIcon.ContextMenuStrip = $contextMenu

function UpdateTray {
    $running = IsServerRunning
    $icon = New-TrayIcon $running
    if ($icon) { $trayIcon.Icon = $icon }
    $trayIcon.Text = if ($running) { "Documenten Regiecentrum - actief" } else { "Documenten Regiecentrum - gestopt" }
    $miOpen.Enabled    = $running
    $miStop.Enabled    = $running
    $miRestart.Enabled = $true
}

# -- Events --
$miOpen.Add_Click(    { Open-InBrowser })
$miRestart.Add_Click( { $script:userStopped = $false; Restart-Server; if (IsServerRunning) { Open-InBrowser } })
$miStop.Add_Click({
    $script:userStopped = $true
    Stop-Server; UpdateTray
    $trayIcon.ShowBalloonTip(2000, "Gestopt", "De server is gestopt.", [System.Windows.Forms.ToolTipIcon]::Info)
})
$miExit.Add_Click({
    Stop-Server
    try { Remove-Item $lockFile -Force } catch {}
    $trayIcon.Visible = $false
    $trayIcon.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
$trayIcon.Add_DoubleClick({
    if (IsServerRunning) { Open-InBrowser } else { $script:userStopped = $false; Restart-Server; if (IsServerRunning) { Open-InBrowser } }
})

# -- Status-timer elke 5 sec --
$script:wasRunning        = $true
$script:userStopped       = $false  # vlag: gebruiker heeft bewust gestopt — geen auto-herstart
$script:failCount         = 0       # opeenvolgende mislukte checks (filter valse alarmen)
$script:lastRestartTime   = [datetime]::MinValue
$script:restartPogingen   = 0       # herstarts zonder succesvolle tussenkomst
$restartTriggerFile       = Join-Path $scriptDir ".restart-trigger"

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({
    # ── Herstart-trigger van de updater? ─────────────────────────────
    if (Test-Path $restartTriggerFile) {
        Log "Herstart-trigger gevonden na update — server herstarten"
        Remove-Item $restartTriggerFile -Force -ErrorAction SilentlyContinue
        $script:userStopped      = $false
        $script:restartPogingen  = 0
        $script:failCount        = 0
        Restart-Server
        UpdateTray
        if (IsServerRunning) {
            $trayIcon.ShowBalloonTip(3000, "Update voltooid", "Server is bijgewerkt en herstart.", [System.Windows.Forms.ToolTipIcon]::Info)
            Open-InBrowser
        } else {
            $trayIcon.ShowBalloonTip(4000, "Opstartfout na update", "Server kon niet worden gestart. Controleer de logbestanden.", [System.Windows.Forms.ToolTipIcon]::Error)
        }
        return
    }

    # ── Normale statuscheck ──────────────────────────────────────────
    $running = IsServerRunning

    # Valse alarm filter: pas actie ondernemen na 2 opeenvolgende mislukte checks
    if (-not $running) {
        $script:failCount++
    } else {
        $script:failCount        = 0
        $script:restartPogingen  = 0   # reset pogingenteller als server weer draait
    }

    UpdateTray

    if ($script:wasRunning -and ($script:failCount -ge 2) -and -not $script:userStopped) {
        $secSinceRestart = ([datetime]::Now - $script:lastRestartTime).TotalSeconds

        if ($script:restartPogingen -ge 3) {
            # Drie pogingen gehad — geef op, meld aan gebruiker
            Log "Server herhaaldelijk gestopt na $($script:restartPogingen) pogingen — stoppen met herstarten"
            $trayIcon.ShowBalloonTip(5000, "Opstartfout", "Server kon niet worden gestart. Klik rechts op het icoontje → Server herstarten.", [System.Windows.Forms.ToolTipIcon]::Error)
            $script:userStopped     = $true   # stop auto-herstart tot gebruiker handmatig ingrijpt
            $script:restartPogingen = 0
        } elseif ($secSinceRestart -gt 20) {
            # Cooldown verstreken — probeer opnieuw (geen Sleep in UI-thread!)
            Log "Server onverwacht gestopt - automatisch herstarten (poging $($script:restartPogingen + 1))"
            $script:lastRestartTime  = [datetime]::Now
            $script:restartPogingen++
            $script:failCount        = 0
            Start-Server
            # Resultaat controle volgt bij de volgende timer-tick (geen blocking sleep)
        }
    }

    if ($running) { $script:wasRunning = $true  }
    else          { $script:wasRunning = $false }
})
$timer.Start()

Log "Tray initialiseren"
UpdateTray
$trayIcon.Visible = $true
Log "Tray zichtbaar"

# -- Auto-start: als de server niet draait bij opstarten, start hem en open de browser --
if (-not (IsServerRunning)) {
    Log "Server niet actief bij opstarten - auto-starten"
    Start-Server
    # Wacht tot de server luistert (max 10 seconden)
    $waited = 0
    while (-not (IsServerRunning) -and $waited -lt 10000) {
        Start-Sleep -Milliseconds 500
        $waited += 500
    }
    Log "Auto-start klaar: running=$(IsServerRunning) (gewacht: ${waited}ms)"
    UpdateTray
    if (IsServerRunning) {
        $trayIcon.ShowBalloonTip(2000, "Documenten Regiecentrum", "Server actief - poort $serverPort", [System.Windows.Forms.ToolTipIcon]::Info)
        Start-Sleep -Milliseconds 800
        Open-InBrowser
    } else {
        $trayIcon.ShowBalloonTip(4000, "Opstartfout", "Server kon niet worden gestart. Controleer de logbestanden.", [System.Windows.Forms.ToolTipIcon]::Error)
    }
} else {
    Log "Server al actief bij opstarten"
    $trayIcon.ShowBalloonTip(2000, "Documenten Regiecentrum", "Server actief - poort $serverPort", [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Milliseconds 800
    Open-InBrowser
}

Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action {
    try { Remove-Item $lockFile -Force } catch {}
} | Out-Null

[System.Windows.Forms.Application]::Run()
Log "Application.Run gestopt - tray afgesloten"
