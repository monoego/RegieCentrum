// ── Diagnose script — Documenten Regiecentrum ──
// Uitvoeren met: node diagnose.js
// Zet dit bestand tijdelijk in M:\DB_Docs\ en voer het uit

const fs   = require("fs");
const path = require("path");
const os   = require("os");
const { execSync } = require("child_process");

const ROOT = __dirname;

console.log("\n🔍 Documenten Regiecentrum — Diagnose\n" + "=".repeat(40));

// 1. Welke bestanden bestaan er?
const files = ["cert.pem","key.pem","cert-ips.json","config.json"];
console.log("\n📁 Bestanden in", ROOT);
for (const f of files) {
  const fp = path.join(ROOT, f);
  const exists = fs.existsSync(fp);
  const size   = exists ? fs.statSync(fp).size : 0;
  console.log(`   ${exists ? "✅" : "❌"} ${f} ${exists ? `(${size} bytes)` : "(niet gevonden)"}`);
}

// 2. Inhoud cert-ips.json
const ipsPath = path.join(ROOT, "cert-ips.json");
if (fs.existsSync(ipsPath)) {
  try {
    const ips = JSON.parse(fs.readFileSync(ipsPath,"utf8"));
    console.log("\n📋 cert-ips.json:", ips);
  } catch(e) {
    console.log("\n⚠️  cert-ips.json onleesbaar:", e.message);
  }
}

// 3. Huidige lokale IPs
const ifaces = os.networkInterfaces();
const localIPs = [];
for (const iface of Object.values(ifaces)) {
  for (const addr of iface) {
    if (addr.family === "IPv4" && !addr.internal) localIPs.push(addr.address);
  }
}
console.log("\n🌐 Huidige lokale IPs:", localIPs.length ? localIPs : ["(geen — niet verbonden met netwerk?)"]);

// 4. OpenSSL beschikbaar?
console.log("\n🔧 OpenSSL zoeken:");
const opensslCandidates = [
  "openssl",
  path.join(path.dirname(process.execPath), "openssl.exe"),
  path.join(ROOT, "runtime", "openssl.exe"),
  path.join(ROOT, "openssl.exe"),
];
let opensslFound = null;
for (const bin of opensslCandidates) {
  try {
    const ver = execSync(`"${bin}" version`, { timeout: 3000 }).toString().trim();
    console.log(`   ✅ Gevonden: ${bin}`);
    console.log(`      Versie: ${ver}`);
    opensslFound = bin;
    break;
  } catch {}
}
if (!opensslFound) {
  console.log("   ❌ openssl.exe nergens gevonden");
  console.log("   Gezocht op:");
  for (const c of opensslCandidates) console.log("     -", c);
  console.log("\n   → OPLOSSING: download openssl.exe en zet hem in de runtime\\ map");
  console.log("     https://slproweb.com/products/Win32OpenSSL.html (Win64 Light versie)");
  console.log("     Of: kopieer openssl.exe uit C:\\Program Files\\Git\\usr\\bin\\ als Git is geïnstalleerd");
}

// 4b. Inhoud runtime map
const runtimeDir = path.join(ROOT, "runtime");
if (fs.existsSync(runtimeDir)) {
  const rFiles = fs.readdirSync(runtimeDir).filter(f => f.toLowerCase().includes("ssl") || f.toLowerCase().includes("node"));
  console.log("\n📂 runtime\\ map (ssl/node bestanden):", rFiles.length ? rFiles : ["(geen ssl/node bestanden)"]);
} else {
  console.log("\n📂 runtime\\ map: niet gevonden op", runtimeDir);
}

// 5. Cert geldig proberen te lezen
const certPath = path.join(ROOT, "cert.pem");
const keyPath  = path.join(ROOT, "key.pem");
if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  try {
    const https = require("https");
    const tls   = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
    // Probeer een test-server te starten op poort 9999
    const server = https.createServer(tls, (req,res) => res.end("ok"));
    server.on("error", (e) => {
      console.log("\n❌ Cert laden mislukt:", e.message);
      console.log("   → Verwijder cert.pem en key.pem, dan maakt de server automatisch nieuwe aan");
      server.close();
    });
    server.listen(9999, () => {
      console.log("\n✅ Cert is geldig en HTTPS werkt technisch");
      server.close();
    });
  } catch(e) {
    console.log("\n❌ Cert lezen mislukt:", e.message);
  }
} else {
  console.log("\n⚠️  Geen cert.pem/key.pem gevonden — wordt aangemaakt bij serverstart");
}

// 6. Poort 4173 bezet?
console.log("\n🔌 Poort check:");
const net = require("net");
const tester = net.createServer();
tester.once("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.log("   ⚠️  Poort 4173 is al in gebruik — is de server al actief?");
    console.log("   → Sluit de andere instantie eerst (taskkill /f /im node.exe)");
  } else {
    console.log("   ❌ Poort fout:", e.message);
  }
});
tester.once("listening", () => {
  console.log("   ✅ Poort 4173 is vrij");
  tester.close();
});
tester.listen(4173);

// 7. Samenvatting
setTimeout(() => {
  console.log("\n" + "=".repeat(40));
  console.log("📋 Samenvatting acties:");
  if (!fs.existsSync(certPath)) {
    console.log("   → Geen cert: wordt automatisch aangemaakt bij serverstart");
  }
  if (!localIPs.length) {
    console.log("   → Geen lokaal IP: verbind met wifi/ethernet");
  }
  console.log("\nKopieer deze output en deel hem als je hulp nodig hebt.\n");
}, 500);
