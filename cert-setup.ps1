param([string]$AppDir = "")

if (-not $AppDir) {
    $AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

$openssl = Join-Path $AppDir "runtime\openssl.exe"
if (-not (Test-Path $openssl)) { exit 0 }

$caKey  = Join-Path $AppDir "ca-key.pem"
$caCert = Join-Path $AppDir "ca.pem"
$srvKey = Join-Path $AppDir "key.pem"
$srvCrt = Join-Path $AppDir "cert.pem"

function Is-ValidPem($path) {
    if (-not (Test-Path $path)) { return $false }
    $content = Get-Content $path -Raw -ErrorAction SilentlyContinue
    return $content -match "-----BEGIN "
}

function Remove-IfInvalid($path) {
    if ((Test-Path $path) -and -not (Is-ValidPem $path)) {
        Remove-Item $path -Force -ErrorAction SilentlyContinue
    }
}

# Verwijder corrupte bestanden zodat we ze opnieuw aanmaken
Remove-IfInvalid $caKey
Remove-IfInvalid $caCert
Remove-IfInvalid $srvKey
Remove-IfInvalid $srvCrt

# ── Lokale CA aanmaken (eenmalig) ──
if (-not (Is-ValidPem $caKey) -or -not (Is-ValidPem $caCert)) {
    & $openssl genrsa -out $caKey 2048 2>$null
    & $openssl req -new -x509 -days 7300 -key $caKey -out $caCert `
        -subj "/CN=Documenten Regiecentrum CA" 2>$null
}

if (-not (Is-ValidPem $caCert)) {
    # OpenSSL mislukt (bijv. ontbrekende DLLs) — server maakt zelf certs aan bij eerste start
    exit 0
}

# ── Server-certificaat aanmaken ──
if (-not (Is-ValidPem $srvKey) -or -not (Is-ValidPem $srvCrt)) {
    $cfgPath = Join-Path $env:TEMP "dr-openssl-san.cnf"
    $csrPath = Join-Path $env:TEMP "dr-server-csr.pem"

    @"
[req]
default_bits       = 2048
prompt             = no
distinguished_name = dn
x509_extensions    = v3_req
req_extensions     = v3_req

[dn]
CN = localhost

[v3_req]
subjectAltName      = DNS:localhost,IP:127.0.0.1
basicConstraints    = CA:FALSE
keyUsage            = digitalSignature, keyEncipherment
extendedKeyUsage    = serverAuth
"@ | Set-Content $cfgPath -Encoding ASCII

    & $openssl genrsa -out $srvKey 2048 2>$null
    & $openssl req -new -key $srvKey -out $csrPath -config $cfgPath 2>$null
    & $openssl x509 -req -in $csrPath -CA $caCert -CAkey $caKey `
        -CAcreateserial -out $srvCrt -days 3650 `
        -extfile $cfgPath -extensions v3_req 2>$null

    Remove-Item $cfgPath, $csrPath -ErrorAction SilentlyContinue

    # Verwijder ongeldige output zodat de server ze opnieuw aanmaakt
    Remove-IfInvalid $srvKey
    Remove-IfInvalid $srvCrt
}

# ── CA installeren in Windows Trusted Root (CurrentUser, geen UAC) ──
$marker = Join-Path $AppDir "ca-installed.marker"
if (-not (Test-Path $marker) -and (Is-ValidPem $caCert)) {
    try {
        $cert  = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 $caCert
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store "Root","CurrentUser"
        $store.Open("ReadWrite")
        $store.Add($cert)
        $store.Close()
        $mtime = [long](Get-Item $caCert).LastWriteTimeUtc.Subtract([datetime]"1970-01-01").TotalMilliseconds
        "{`"caMtime`":$mtime}" | Set-Content $marker -Encoding ASCII
    } catch {}
}
