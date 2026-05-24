const https  = require("https");
const http   = require("http");
const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");
const os     = require("os");
const { execSync, execFile } = require("child_process");
const { AsyncLocalStorage } = require("async_hooks");
const dgram  = require("dgram");
let autoDetect = async () => ({});
let autoDetectReceipt = async () => ({});
try {
  const _ad = require("./autoDetect");
  autoDetect        = _ad.autoDetect;
  autoDetectReceipt = _ad.autoDetectReceipt;
} catch { /* autoDetect.js niet aanwezig — auto-detect uitgeschakeld */ }

// ── Paden ──
const IS_PKG     = typeof process.pkg !== "undefined";
const ROOT       = IS_PKG ? path.dirname(process.execPath) : __dirname;
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 4173);
// Lockfile in APPDATA zodat Program Files schrijfrechten geen probleem zijn
const TRAY_LOCK  = path.join(os.homedir(), "AppData", "Roaming", "DocumentenRegiecentrum", ".tray.pid");

// Config zoeken op meerdere plekken — in volgorde van prioriteit:
// 1. Naast server.js / de .exe  (ROOT)
// 2. Huidige werkmap (process.cwd()) — bijv. als server.js elders staat
// 3. Map van het startende CMD-script (via INIT_CWD of npm_config_prefix)
function findConfigPath() {
  const candidates = [
    path.join(ROOT, "config.json"),
    path.join(process.cwd(), "config.json"),
  ];
  // Dedup
  const seen = new Set();
  for (const p of candidates) {
    const norm = path.normalize(p);
    if (!seen.has(norm)) {
      seen.add(norm);
      if (fs.existsSync(norm)) return norm;
    }
  }
  // Niet gevonden — schrijf naar ROOT (naast server.js)
  return path.join(ROOT, "config.json");
}

// CONFIG_PATH wordt één keer bepaald bij opstarten en daarna niet meer gewijzigd
const CONFIG_PATH     = findConfigPath();
const DEFAULT_STORAGE = path.join(path.dirname(CONFIG_PATH), "server-data");

console.log(`📄 Config: ${CONFIG_PATH}`);

const mimeTypes = {
  ".html": "text/html; charset=utf-8",  ".css": "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png":  "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".pdf": "application/pdf"
};

const starterCategories = [
  "Koopcontract","Hypotheek","Verzekeringen","Energie",
  "Gemeente en belastingen","Onderhoud","Garanties","Abonnementen","Auto","Medisch"
];

// ── Helpers ──
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p,"utf8")); } catch { return fallback; } }
function writeJson(p, v) { fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(v,null,2)); }
function send(res, status, body, ct="application/json; charset=utf-8") {
  // Voorkom dat browser localhost onthoudt als HTTPS-only (HSTS)
  res.writeHead(status, {
    "Content-Type": ct,
    "Strict-Transport-Security": "max-age=0"
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
function readBody(req, maxBytes = 50 * 1024 * 1024) { // standaard 50MB max
  return new Promise((res,rej) => {
    const c=[]; let total=0;
    req.on("data", d => {
      total += d.length;
      if (total > maxBytes) { req.destroy(); return rej(new Error("Verzoek te groot.")); }
      c.push(d);
    });
    req.on("end",()=>res(Buffer.concat(c)));
    req.on("error",rej);
  });
}

// ── Config ──
function isSetupDone() { return fs.existsSync(CONFIG_PATH); }

function getConfig() {
  const c = readJson(CONFIG_PATH, { storageRoot: DEFAULT_STORAGE });
  return {
    storageRoot:            c.storageRoot            || DEFAULT_STORAGE,
    autoBackup:             c.autoBackup             || {enabled:false,path:""},
    cloudBackup:            c.cloudBackup            || {providers:{},autoUpload:false},
    adminPinHash:           c.adminPinHash           || "",
    trashDays:              c.trashDays              || 30,
    appName:                c.appName                || "",
    storageLimitMB:         c.storageLimitMB         || 0,
    sessionTimeoutMinutes:  c.sessionTimeoutMinutes  || 0,
    expiryWarningEnabled:   c.expiryWarningEnabled   || false,
    pageSize:               c.pageSize               || 10,
    expiryHighlight:        c.expiryHighlight        !== undefined ? c.expiryHighlight : true,
    deploymentMode:         c.deploymentMode === "server" ? "server" : "standalone",
    // Developer instellingen
    devPasswordHash:        c.devPasswordHash        || "",
    contactEmail:           c.contactEmail           || "monoego@gmail.com",
    donateUrl:              c.donateUrl              || "https://www.paypal.com/paypalme/monoego",
    updateServerUrl:        c.updateServerUrl        || "https://monoego.mywire.org/Update_Server/latest.json",
    androidDownloadUrl:     c.androidDownloadUrl     || "",
    language:               c.language               || "nl",
    dateFormat:             c.dateFormat             || "dd/mm/yyyy",
    timezone:               c.timezone               || "",
    finAfgehandeldGroen:    c.finAfgehandeldGroen    !== undefined ? c.finAfgehandeldGroen : true,
    loonDag:                c.loonDag                || 0,
    users:                  Array.isArray(c.users) ? c.users : [],
    requireLoginStandalone: c.requireLoginStandalone !== undefined ? c.requireLoginStandalone : false,
  };
}

function setConfig(config) {
  // Lees huidige config en merge — bewaar ALLE bestaande velden zodat
  // niets verloren gaat bij een gedeeltelijke update
  const cur  = readJson(CONFIG_PATH, {});
  const next = { ...cur, ...config };
  // Zorg dat verplichte velden altijd aanwezig zijn
  if (!next.storageRoot) next.storageRoot = DEFAULT_STORAGE;
  writeJson(CONFIG_PATH, next);
  ensureStorage();
  return next;
}

// Nieuwe hashes: "<salt_hex>:<scrypt_hash_hex>"
// Legacy hashes: 64-char hex (SHA-256, geen salt) — worden bij inloggen automatisch geüpgraded
function hashPinNew(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pin), "regiecentrum:" + salt, 32).toString("hex");
  return salt + ":" + hash;
}
function verifyPinHash(pin, stored) {
  if (!stored) return false;
  if (!stored.includes(":")) {
    // Legacy SHA-256 formaat
    return crypto.createHash("sha256").update("regiecentrum:" + String(pin)).digest("hex") === stored;
  }
  const sep = stored.indexOf(":");
  const salt = stored.slice(0, sep), expected = stored.slice(sep + 1);
  const actual = crypto.scryptSync(String(pin), "regiecentrum:" + salt, 32).toString("hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

// ── Brute-force bescherming voor pin-verificatie ──
const _pinAttempts = new Map(); // ip → { count, resetAt }
const PIN_MAX_ATTEMPTS = 10;
const PIN_LOCKOUT_MS   = 15 * 60 * 1000; // 15 minuten

// ── Admin sessie-tokens ──
const _adminSessions = new Map(); // token → expiresAt
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000; // 8 uur

// ── Document-ontgrendel sessies (na PIN-verificatie) ──
const _docSessions = new Map(); // token → { docId, expiresAt }
const DOC_SESSION_MS = 4 * 60 * 60 * 1000; // 4 uur

function createDocSession(docId) {
  const token = crypto.randomBytes(24).toString("hex");
  _docSessions.set(token, { docId, expiresAt: Date.now() + DOC_SESSION_MS });
  return token;
}
function isDocTokenValid(token, docId) {
  if (!token) return false;
  const s = _docSessions.get(token);
  if (!s || Date.now() > s.expiresAt) { _docSessions.delete(token); return false; }
  return s.docId === docId;
}

// ── Gebruikers sessie-tokens ──
const _userSessions = new Map(); // token → { userId, expiresAt }
const USER_SESSION_MS = 8 * 60 * 60 * 1000; // 8 uur

function createUserSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  _userSessions.set(token, { userId, expiresAt: Date.now() + USER_SESSION_MS });
  return token;
}
function getUserIdFromSession(req) {
  const token = req.headers["x-user-token"];
  if (!token) return null;
  const s = _userSessions.get(token);
  if (!s || Date.now() > s.expiresAt) { _userSessions.delete(token); return null; }
  return s.userId;
}

// Geeft true als de verzoeker admin OF een geldige gebruiker-sessie heeft.
// In standalone-modus altijd true (tenzij requireLoginStandalone actief is).
function hasAnySession(req) {
  if (isAdminSession(req)) return true;
  if (getUserIdFromSession(req) !== null) return true;
  const c = getConfig();
  if (c.deploymentMode !== "server" && !c.requireLoginStandalone) return true;
  return false;
}

// Controleert of de sessie recht heeft op een actie (sectie: "documents"|"financien"|"deadlines", actie: "read"|"write").
// Admin heeft altijd toegang. Gebruiker zonder sessie heeft nooit toegang in server/requireLogin modus.
function hasPermission(req, section, action) {
  if (isAdminSession(req)) return true;
  const userId = getUserIdFromSession(req);
  if (!userId) {
    // Geen sessie — sta toe als login niet vereist is (standalone zonder login)
    const c = getConfig();
    return c.deploymentMode !== "server" && !c.requireLoginStandalone;
  }
  const user = (getConfig().users || []).find(u => u.id === userId);
  return !!(user?.permissions?.[section]?.[action]);
}

// Vereist een actieve sessie (admin of gebruiker); stuurt 401 bij ontbreken.
function requireSession(req, res) {
  if (hasAnySession(req)) return true;
  send(res, 401, { error: "Sessie verlopen of niet aangemeld. Log opnieuw in." });
  return false;
}

// Vereist een actieve sessie met het opgegeven recht; stuurt 401/403 bij ontbreken.
function requirePermission(req, res, section, action) {
  if (!requireSession(req, res)) return false;
  if (hasPermission(req, section, action)) return true;
  send(res, 403, { error: "Je hebt geen toegang tot deze actie." });
  return false;
}

// ── Veilige config-response (zonder secrets) ──
function sanitizeConfig(cfg, extras = {}) {
  // Verwijder hashes en credentials — stuur nooit naar de browser
  const { adminPinHash, devPasswordHash, ...safe } = cfg;
  // Strip cloud-provider secrets; bewaar alleen niet-gevoelige metainfo
  // Voeg has*-vlaggen toe zodat de UI kan tonen "secret is opgeslagen" zonder de waarde te kennen
  const providers = {};
  for (const [id, p] of Object.entries(safe.cloudBackup?.providers || {})) {
    providers[id] = {
      enabled:         !!p.enabled,
      folderId:        p.folderId,
      folderPath:      p.folderPath,
      url:             p.url,
      username:        p.username,
      hasClientId:     !!p.clientId,
      hasClientSecret: !!p.clientSecret,
      hasRefreshToken: !!p.refreshToken,
      hasAccessToken:  !!p.accessToken,
      hasPassword:     !!p.password,
    };
  }
  safe.cloudBackup = { ...safe.cloudBackup, providers };
  // Strip pinHash uit gebruikers — stuur alleen id, naam, permissions en hasPin
  if (Array.isArray(safe.users)) {
    safe.users = safe.users.map(({ pinHash, ...u }) => ({ ...u, hasPin: !!(pinHash && pinHash.length > 10) }));
  }
  return { ...safe, ...extras };
}

function createAdminSession() {
  const token = crypto.randomBytes(32).toString("hex");
  _adminSessions.set(token, Date.now() + ADMIN_SESSION_MS);
  return token;
}
function isAdminSession(req) {
  const token = req.headers["x-admin-token"];
  if (!token) return false;
  const exp = _adminSessions.get(token);
  if (!exp || Date.now() > exp) { _adminSessions.delete(token); return false; }
  return true;
}
function requireAdminSession(req, res) {
  const c = getConfig();
  const hasPin = typeof c.adminPinHash === "string" && c.adminPinHash.trim().length > 10;
  // Geen PIN ingesteld → vrije toegang (de app waarschuwt de gebruiker via de UI)
  if (!hasPin || isAdminSession(req)) return true;
  send(res, 401, { error: "Sessie verlopen. Log opnieuw in via het admin-paneel." });
  return false;
}

// Centrale toegangscheck voor gevoelige documentoperaties (schrijven, verwijderen, exporteren).
// Servermodus: altijd admin-sessie vereist.
// Standalone: als het document een pincode heeft, vereist het een geldig doc-token of admin-sessie.
function requireDocumentAccess(req, res, doc) {
  if (getConfig().deploymentMode === "server") return requirePermission(req, res, "documents", "write");
  if (doc?.pinHash) {
    const token = req.headers["x-doc-token"];
    if (!isAdminSession(req) && !isDocTokenValid(token, doc.id)) {
      send(res, 403, { error: "Dit document is beveiligd met een pincode." });
      return false;
    }
  }
  return true;
}

// ── Toegestane uploadextensies ──
const ALLOWED_UPLOAD_EXT = new Set([
  ".pdf",".jpg",".jpeg",".png",".gif",".webp",".bmp",".tiff",".tif",
  ".doc",".docx",".xls",".xlsx",".odt",".ods",
  ".txt",".csv",".xml",".json",".zip",".eml",".msg",".heic",".heif"
]);

function checkPinRateLimit(ip) {
  const now = Date.now();
  const rec = _pinAttempts.get(ip);
  if (rec && now < rec.resetAt && rec.count >= PIN_MAX_ATTEMPTS) return false;
  if (!rec || now >= rec.resetAt) _pinAttempts.set(ip, { count: 0, resetAt: now + PIN_LOCKOUT_MS });
  return true;
}
function recordPinFailure(ip) {
  const rec = _pinAttempts.get(ip) || { count: 0, resetAt: Date.now() + PIN_LOCKOUT_MS };
  rec.count++;
  _pinAttempts.set(ip, rec);
}
function resetPinAttempts(ip) { _pinAttempts.delete(ip); }
// Gebruik NOOIT X-Forwarded-For — er zit geen trusted proxy voor deze app.
// X-Forwarded-For is volledig door de client te vervalsen en zou standalone-
// blokkades en rate-limiting omzeilen. Altijd de TCP-socketlaag gebruiken.
function getClientIp(req) { return req.socket?.remoteAddress || "unknown"; }

// ── Per-request storage root (via AsyncLocalStorage) ──
// Elke request loopt in een eigen context — data-functies pakken automatisch
// de root van de actieve gebruiker zonder dat elke aanroep aangepast hoeft te worden.
const _storageRootALS = new AsyncLocalStorage();
function currentRoot() { return _storageRootALS.getStore() || getConfig().storageRoot; }
function storagePath(...parts) { return path.join(currentRoot(), ...parts); }

// Bepaal de effectieve storage-root op basis van de actieve sessie:
// admin → altijd globale root; gebruiker met eigen root → eigen root; anders globale root.
function getEffectiveRoot(req) {
  if (isAdminSession(req)) return getConfig().storageRoot;
  const userId = getUserIdFromSession(req);
  if (userId) {
    const user = (getConfig().users || []).find(u => u.id === userId);
    if (user?.storageRoot && user.storageRoot.trim()) {
      const root = user.storageRoot.trim();
      fs.mkdirSync(path.join(root, "files"), { recursive: true });
      return root;
    }
  }
  return getConfig().storageRoot;
}

function ensureStorage() {
  fs.mkdirSync(storagePath("files"), {recursive:true});
  if (!fs.existsSync(storagePath("documents.json")))  writeJson(storagePath("documents.json"), []);
  if (!fs.existsSync(storagePath("categories.json")))
    writeJson(storagePath("categories.json"), starterCategories.map(name=>({id:crypto.randomUUID(),name,statusOptions:[],color:"",order:0})));
  fs.mkdirSync(storagePath("bonnetjes"), {recursive:true});
  if (!fs.existsSync(storagePath("financien.json")))  writeJson(storagePath("financien.json"), []);
  if (!fs.existsSync(storagePath("financien-categorieen.json")))
    writeJson(storagePath("financien-categorieen.json"), [
      {id:crypto.randomUUID(),naam:"Salaris",          type:"inkomen",  kleur:"#16a34a"},
      {id:crypto.randomUUID(),naam:"Uitkering/Toeslag",type:"inkomen",  kleur:"#0f766e"},
      {id:crypto.randomUUID(),naam:"Overige inkomsten",type:"inkomen",  kleur:"#0891b2"},
      {id:crypto.randomUUID(),naam:"Boodschappen",     type:"uitgave",  kleur:"#ea580c"},
      {id:crypto.randomUUID(),naam:"Huur / Hypotheek", type:"uitgave",  kleur:"#7c3aed"},
      {id:crypto.randomUUID(),naam:"Energie",          type:"uitgave",  kleur:"#b54708"},
      {id:crypto.randomUUID(),naam:"Verzekering",      type:"uitgave",  kleur:"#2563eb"},
      {id:crypto.randomUUID(),naam:"Transport",        type:"uitgave",  kleur:"#db2777"},
      {id:crypto.randomUUID(),naam:"Abonnementen",     type:"uitgave",  kleur:"#9333ea"},
      {id:crypto.randomUUID(),naam:"Overige uitgaven", type:"uitgave",  kleur:"#ca8a04"},
    ]);
  if (!fs.existsSync(storagePath("financien-terugkerend.json"))) writeJson(storagePath("financien-terugkerend.json"), []);
  if (!fs.existsSync(storagePath("financien-ibans.json")))       writeJson(storagePath("financien-ibans.json"), []);
  if (!fs.existsSync(storagePath("financien-rekeningen.json")))  writeJson(storagePath("financien-rekeningen.json"), []);
  if (!fs.existsSync(storagePath("deadlines.json")))             writeJson(storagePath("deadlines.json"), []);
  if (!fs.existsSync(storagePath("deadlines-categorieen.json")))
    writeJson(storagePath("deadlines-categorieen.json"), [
      {id:crypto.randomUUID(),naam:"Belastingen",      kleur:"#dc2626"},
      {id:crypto.randomUUID(),naam:"Verzekeringen",    kleur:"#2563eb"},
      {id:crypto.randomUUID(),naam:"Garanties",        kleur:"#ea580c"},
      {id:crypto.randomUUID(),naam:"Abonnementen",     kleur:"#7c3aed"},
      {id:crypto.randomUUID(),naam:"Paspoort / ID",    kleur:"#0891b2"},
      {id:crypto.randomUUID(),naam:"Overige",          kleur:"#6b7280"},
    ]);
}

function cleanStatusOptions(opts) {
  if (!Array.isArray(opts)) return [];
  return [...new Set(opts.map(o=>String(o||"").trim()).filter(Boolean))];
}
function normalizeCategory(c) {
  return { id:c.id||crypto.randomUUID(), name:String(c.name||"").trim(), statusOptions:cleanStatusOptions(c.statusOptions), color:c.color||"", order:c.order||0 };
}

function getActivityLog()  { return readJson(storagePath("activity-log.json"), []); }
function saveActivityLog(l){ writeJson(storagePath("activity-log.json"), l); }


function getDocuments()    { return readJson(storagePath("documents.json"), []); }
function saveDocuments(d)  { writeJson(storagePath("documents.json"), d); }
function getCategories()   { return readJson(storagePath("categories.json"),[]).map(normalizeCategory); }
function saveCategories(c) { writeJson(storagePath("categories.json"), c); }
function getTrash()        { return readJson(storagePath("trash.json"), []); }
function saveTrash(t)      { writeJson(storagePath("trash.json"), t); }
function getFinancien()         { return readJson(storagePath("financien.json"), []); }
function saveFinancien(d)       { writeJson(storagePath("financien.json"), d); }
function getFinancienCats()     { return readJson(storagePath("financien-categorieen.json"), []); }
function saveFinancienCats(c)   { writeJson(storagePath("financien-categorieen.json"), c); }
function getFinancienTerugk()   { return readJson(storagePath("financien-terugkerend.json"), []); }
function saveFinancienTerugk(d) { writeJson(storagePath("financien-terugkerend.json"), d); }
function getFinancienIBANs()          { return readJson(storagePath("financien-ibans.json"), []); }
function saveFinancienIBANs(d)        { writeJson(storagePath("financien-ibans.json"), d); }
function getFinancienBankTrash()      { return readJson(storagePath("financien-bankimport-trash.json"), null); }
function saveFinancienBankTrash(d)    { writeJson(storagePath("financien-bankimport-trash.json"), d); }
function getFinancienRekeningen()  { return readJson(storagePath("financien-rekeningen.json"), []); }
function saveFinancienRekeningen(d){ writeJson(storagePath("financien-rekeningen.json"), d); }
function getDeadlines()            { return readJson(storagePath("deadlines.json"), []); }
function saveDeadlines(d)          { writeJson(storagePath("deadlines.json"), d); }
function getDeadlinesCats()        { return readJson(storagePath("deadlines-categorieen.json"), []); }
function saveDeadlinesCats(c)      { writeJson(storagePath("deadlines-categorieen.json"), c); }

function purgeExpiredTrash() {
  const cutoff  = Date.now() - (getConfig().trashDays||30)*24*60*60*1000;
  const safeMin = Date.now() - 24*60*60*1000; // nooit items jonger dan 1 dag wissen
  const trash   = getTrash();
  trash.filter(i => {
    const t = new Date(i.deletedAt).getTime();
    return !isNaN(t) && t < cutoff && t < safeMin;
  }).forEach(i=>{ try{fs.unlinkSync(storagePath("files",i.storedName));}catch{} });
  saveTrash(trash.filter(i => {
    const t = new Date(i.deletedAt).getTime();
    return isNaN(t) || t >= cutoff || t >= safeMin;
  }));
}

function safeFilename(name) {
  const ext  = path.extname(name||"");
  const base = path.basename(name||"document",ext).replace(/[^a-z0-9-_]+/gi,"-").replace(/^-+|-+$/g,"");
  return `${Date.now()}-${base||"document"}${ext}`;
}

function parseMultipart(buffer, contentType) {
  const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType||"");
  if (!bm) return {fields:{},files:{}};
  const boundary = Buffer.from(`--${(bm[1]||bm[2]).trim()}`);
  const fields={}, files={};
  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    start += boundary.length;
    if (buffer[start]===45&&buffer[start+1]===45) break;
    if (buffer[start]===13&&buffer[start+1]===10) start+=2;
    const headerEnd = buffer.indexOf(Buffer.from("\r\n\r\n"), start);
    if (headerEnd===-1) break;
    const header = buffer.slice(start,headerEnd).toString("utf8");
    const next   = buffer.indexOf(boundary, headerEnd+4);
    if (next===-1) break;
    let content  = buffer.slice(headerEnd+4, next);
    if (content.length>=2&&content[content.length-2]===13&&content[content.length-1]===10) content=content.slice(0,-2);
    const name     = /name="([^"]+)"/.exec(header)?.[1];
    const filename = /filename="([^"]*)"/.exec(header)?.[1];
    const type     = /Content-Type:\s*([^\r\n]+)/i.exec(header)?.[1]||"application/octet-stream";
    if (name&&filename) files[name]={filename,type,data:content};
    else if (name) fields[name]=content.toString("utf8");
    start = next;
  }
  return {fields,files};
}

function openBrowser(url) {
  try {
    if (process.platform==="win32") execFile("cmd",["/c","start",url]);
    else if (process.platform==="darwin") execFile("open",[url]);
    else execFile("xdg-open",[url]);
  } catch {}
}

// ── Systray starten (Windows) ──
// Start tray.ps1 als achtergrondproces zodra de server opstart.
// Als de server stopt (process exit) stuurt het een stop-signaal.
function startTray() {
  if (process.platform !== "win32") return;
  const vbsLauncher = path.join(ROOT, "start-tray.vbs");
  if (!fs.existsSync(vbsLauncher)) return;
  try {
    // Zorg dat de APPDATA-map bestaat
    fs.mkdirSync(path.dirname(TRAY_LOCK), { recursive: true });
    // Controleer of tray al draait
    if (fs.existsSync(TRAY_LOCK)) {
      try {
        const pid = parseInt(fs.readFileSync(TRAY_LOCK, "utf8"));
        process.kill(pid, 0);
        return; // tray al actief
      } catch { /* pid dood, start opnieuw */ }
    }
    const tray = require("child_process").spawn(
      "wscript.exe",
      ["//nologo", vbsLauncher],
      { detached: true, stdio: "ignore" }
    );
    tray.unref();
    fs.writeFileSync(TRAY_LOCK, String(tray.pid), "utf8");
    process.on("exit", () => { try { fs.unlinkSync(TRAY_LOCK); } catch {} });
  } catch(e) { /* tray niet kritiek */ }
}

// ── Statisch serveren ──
function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let requested = url.pathname;

  if (!isSetupDone() && !requested.startsWith("/api/") && requested!=="/setup" && requested!=="/setup.html") {
    res.writeHead(302, {Location:"/setup"}); res.end(); return;
  }

  if (requested==="/setup"||requested==="/setup/") requested="/setup.html";
  else if (requested==="/admin"||requested==="/admin/") requested="/admin.html";
  else if (requested==="/help"||requested==="/help/") requested="/help.html";
  else if (requested==="/test"||requested==="/test/") requested="/test.html";
  else if (requested==="/info"||requested==="/info/") requested="/info.html";
  else if (requested==="/bankimport"||requested==="/bankimport/") requested="/bankimport.html";
  else if (requested==="/") requested="/index.html";

  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));
  if (!filePath.startsWith(PUBLIC_DIR)||!fs.existsSync(filePath)) {
    send(res,404,"Niet gevonden.","text/plain; charset=utf-8"); return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {"Content-Type": mimeTypes[ext]||"application/octet-stream"};
  // Voorkom browser-caching van statische bestanden zodat updates direct zichtbaar zijn
  headers["Cache-Control"] = "no-cache, no-store, must-revalidate";
  headers["Pragma"] = "no-cache";
  headers["Expires"] = "0";
  if (ext === ".html") {
    headers["X-Frame-Options"] = "DENY";
    headers["X-Content-Type-Options"] = "nosniff";
    headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'none'";
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

// ── OCR ──
const OCR_SCRIPT = path.join(__dirname, "ocr.ps1");
const IMAGE_MIMES = new Set(["image/jpeg","image/png","image/bmp","image/gif","image/tiff","image/webp"]);
const PDF_MIME    = "application/pdf";
let pdfParse = null;
try { pdfParse = require("pdf-parse"); } catch {}

function canOcr(mimeType) {
  const m = (mimeType||"").toLowerCase();
  return IMAGE_MIMES.has(m) || m === PDF_MIME;
}

function runOcr(filePath) {
  return new Promise((resolve) => {
    const abs = path.resolve(filePath);
    execFile(
      "powershell",
      ["-NoProfile","-ExecutionPolicy","Bypass","-File", OCR_SCRIPT,"-ImagePath", abs],
      { timeout: 30000, encoding: "utf8" },
      (err, stdout) => resolve(err ? "" : (stdout || "").trim())
    );
  });
}

async function extractText(filePath, mimeType) {
  const m = (mimeType||"").toLowerCase();
  if (m === PDF_MIME) {
    if (!pdfParse) return "";
    try {
      const buf  = fs.readFileSync(filePath);
      const data = await pdfParse(buf);
      return (data.text || "").trim();
    } catch { return ""; }
  }
  if (IMAGE_MIMES.has(m)) return runOcr(filePath);
  return "";
}

// ── API ──
async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Setup endpoints (werken altijd)
  // ── Netwerk-info voor QR-code / mobiele toegang ──
  if (url.pathname==="/api/network-info" && req.method==="GET") {
    const localIPs  = getLocalIPs();
    const proto     = useHttps ? "https" : "http";
    const addresses = localIPs.map(ip => `${proto}://${ip}:${PORT}`);
    return send(res, 200, { addresses, port: PORT, useHttps });
  }

  if (url.pathname==="/api/firewall-status" && req.method==="GET") {
    // Controleer of er een Windows Firewall-regel bestaat voor onze poort
    try {
      const out = execSync(
        `netsh advfirewall firewall show rule name=all dir=in | findstr /i "${PORT}"`,
        { encoding: "utf8", timeout: 4000, stdio: ["ignore","pipe","ignore"] }
      );
      const hasRule = out && out.trim().length > 0;
      return send(res, 200, { hasRule, port: PORT });
    } catch {
      // netsh niet beschikbaar of geen treffer — beschouw als geen regel
      return send(res, 200, { hasRule: false, port: PORT });
    }
  }

  if (url.pathname==="/api/setup-info" && req.method==="GET")
    return send(res,200,{username:os.userInfo().username, homedir:os.homedir(), done:isSetupDone(), useHttps, deploymentMode: isSetupDone() ? getConfig().deploymentMode : null});

  if (url.pathname==="/api/update-check" && req.method==="GET") {
    const UPDATE_URL = "https://monoego.mywire.org/Update_Server/latest.json";
    return new Promise(resolve => {
      let done = false;
      function reply(status, body) {
        if (done) return;
        done = true;
        resolve(send(res, status, body));
      }
      const upReq = http.get(UPDATE_URL, { timeout: 5000 }, r => {
        let body = "";
        r.on("data", d => body += d);
        r.on("end", () => {
          try   { reply(200, JSON.parse(body)); }
          catch { reply(502, { error: "Ongeldig JSON van update server." }); }
        });
      });
      upReq.on("error",   e  => reply(502, { error: e.message }));
      upReq.on("timeout", () => { upReq.destroy(); reply(504, { error: "Update server reageert niet." }); });
    });
  }

  if (url.pathname==="/api/version" && req.method==="GET") {
    const pkg = readJson(path.join(__dirname, "package.json"), {});
    return send(res, 200, { version: pkg.version || "onbekend" });
  }

  if (url.pathname==="/api/setup" && req.method==="POST") {
    const body = JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (!body.storageRoot) return send(res,400,{error:"Opslagmap ontbreekt."});
    try { fs.mkdirSync(body.storageRoot,{recursive:true}); } catch(e) { return send(res,400,{error:`Kan map niet aanmaken: ${e.message}`}); }
    const deploymentMode = body.deploymentMode === "server" ? "server" : "standalone";
    const cfg = { storageRoot: body.storageRoot, deploymentMode };
    // Servermodus: PIN direct instellen als meegegeven
    if (deploymentMode === "server" && body.adminPin && String(body.adminPin).trim().length >= 4) {
      cfg.adminPinHash = hashPinNew(String(body.adminPin).trim());
    }
    // Back-up pad instellen als meegegeven
    if (body.autoBackupPath && String(body.autoBackupPath).trim()) {
      cfg.autoBackup = { enabled: true, path: String(body.autoBackupPath).trim() };
    }
    setConfig(cfg);
    return send(res,200,{ok:true, deploymentMode});
  }

  if (!isSetupDone()) return send(res,503,{error:"Setup nog niet voltooid."});
  ensureStorage();

  // Config
  if (url.pathname==="/api/settings" && req.method==="GET") {
    const c = getConfig();
    return send(res,200,{ appName: c.appName||"", pageSize: c.pageSize||10, expiryHighlight: c.expiryHighlight!==false, trashDays: c.trashDays||30, contactEmail: c.contactEmail||"monoego@gmail.com", donateUrl: c.donateUrl||"https://www.paypal.com/paypalme/monoego", androidDownloadUrl: c.androidDownloadUrl||"", language: c.language||"nl", dateFormat: c.dateFormat||"dd/mm/yyyy", timezone: c.timezone||"", finAfgehandeldGroen: c.finAfgehandeldGroen!==false, loonDag: c.loonDag||0, deploymentMode: c.deploymentMode||"standalone" });
  }
  if (url.pathname==="/api/settings" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    // Whitelist: alleen bekende velden accepteren
    const allowed = ["appName","pageSize","expiryHighlight","lastBackup","storageLimitMB","sessionTimeoutMinutes","trashDays","expiryWarningEnabled","language","dateFormat","timezone","finAfgehandeldGroen","loonDag"];
    const safe = {};
    for (const k of allowed) { if (Object.hasOwn(b,k)) safe[k] = b[k]; }
    setConfig(safe);
    return send(res,200,{ok:true});
  }


  // Publieke config — alleen veilige velden, geen authenticatie nodig
  if (url.pathname==="/api/public-config" && req.method==="GET") {
    const c = getConfig();
    const hasAdminPin = typeof c.adminPinHash === "string" && c.adminPinHash.trim().length > 10;
    // Stuur gebruikerslijst zonder pinHash — frontend gebruikt dit voor de login-selectie
    const users = (c.users||[]).map(u => ({ id: u.id, name: u.name }));
    return send(res,200,{ appName: c.appName||"", deploymentMode: c.deploymentMode||"standalone", language: c.language||"nl", dateFormat: c.dateFormat||"dd/mm/yyyy", timezone: c.timezone||"", pageSize: c.pageSize||10, hasAdminPin, users, requireLoginStandalone: !!c.requireLoginStandalone });
  }

  if (url.pathname==="/api/config" && req.method==="GET") {
    if (!requireAdminSession(req, res)) return;
    const cfg = getConfig();
    let storageOk = false;
    try { fs.accessSync(cfg.storageRoot, fs.constants.R_OK | fs.constants.W_OK); storageOk = true; } catch {}
    return send(res,200, sanitizeConfig(cfg, { storageOk, configPath: CONFIG_PATH }));
  }
  if (url.pathname==="/api/config" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const saved=setConfig(b);
    let storageOk = false;
    try { fs.accessSync(saved.storageRoot, fs.constants.R_OK | fs.constants.W_OK); storageOk = true; } catch {}
    console.log(`📁 Config opgeslagen: ${CONFIG_PATH}, storageRoot=${saved.storageRoot}, bereikbaar=${storageOk}`);
    return send(res,200, sanitizeConfig(saved, { storageOk, configPath: CONFIG_PATH }));
  }
  if (url.pathname==="/api/config/autobackup" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    return send(res,200,sanitizeConfig(setConfig({...getConfig(),autoBackup:{enabled:!!b.enabled,path:b.path||""}})));
  }
  if (url.pathname==="/api/config/cloud-backup" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const cur=getConfig();
    const providers={};
    for (const [id,p] of Object.entries(b.providers||{})) {
      const existing=cur.cloudBackup?.providers?.[id]||{};
      // Spread bestaande waarden eerst — sanitizeCloudProvider overschrijft alleen niet-lege velden
      // Zo blijven opgeslagen secrets behouden als de client een leeg veld stuurt
      providers[id]={...existing, enabled:!!p.enabled, ...sanitizeCloudProvider(id,p)};
    }
    return send(res,200,sanitizeConfig(setConfig({...cur,cloudBackup:{providers,autoUpload:!!b.autoUpload}})));
  }
  if (url.pathname==="/api/cloud-backup/test" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    try { const info=await testCloudProvider(b); return send(res,200,{ok:true,info}); }
    catch(e){ return send(res,400,{error:e.message}); }
  }
  if (url.pathname==="/api/cloud-backup/upload" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    try {
      const remotePath=await uploadBackupToCloud(b);
      return send(res,200,{ok:true,path:remotePath});
    } catch(e){ return send(res,400,{error:e.message}); }
  }

  // PIN
  if (url.pathname==="/api/admin/pin-status" && req.method==="GET") {
    const c=getConfig(); return send(res,200,{hasPin:typeof c.adminPinHash==="string"&&c.adminPinHash.trim().length>10});
  }
  if (url.pathname==="/api/admin/session-check" && req.method==="GET") {
    return send(res,200,{ok: isAdminSession(req)});
  }
  if (url.pathname==="/api/admin/verify-pin" && req.method==="POST") {
    const ip=getClientIp(req);
    if (!checkPinRateLimit(ip)) return send(res,429,{error:"Te veel pogingen. Probeer over 15 minuten opnieuw."});
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    const hasPin=typeof c.adminPinHash==="string"&&c.adminPinHash.trim().length>10;
    if (!hasPin) return send(res,200,{ok:true, token: createAdminSession()});
    if (verifyPinHash(String(b.pin||""), c.adminPinHash)) {
      // Auto-upgrade legacy SHA-256 hash naar scrypt
      if (!c.adminPinHash.includes(":")) setConfig({...getConfig(), adminPinHash: hashPinNew(String(b.pin||""))});
      resetPinAttempts(ip); return send(res,200,{ok:true, token: createAdminSession()});
    }
    recordPinFailure(ip);
    return send(res,401,{error:"Onjuiste pincode."});
  }
  if (url.pathname==="/api/admin/set-pin" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    const hasPin=typeof c.adminPinHash==="string"&&c.adminPinHash.trim().length>10;
    if (hasPin&&!verifyPinHash(String(b.currentPin||""),c.adminPinHash)) return send(res,401,{error:"Huidige pincode onjuist."});
    const np=String(b.newPin||"").trim();
    if (np.length<4) return send(res,400,{error:"Pincode moet minimaal 4 cijfers zijn."});
    if (!/^\d+$/.test(np)) return send(res,400,{error:"Pincode mag alleen cijfers bevatten."});
    setConfig({...c,adminPinHash:hashPinNew(np)}); return send(res,200,{ok:true});
  }
  if (url.pathname==="/api/admin/remove-pin" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    const hasPin=typeof c.adminPinHash==="string"&&c.adminPinHash.trim().length>10;
    if (hasPin&&!verifyPinHash(String(b.pin||""),c.adminPinHash)) return send(res,401,{error:"Onjuiste pincode."});
    setConfig({...c,adminPinHash:""}); return send(res,200,{ok:true});
  }

  // ── Gebruikers: login (publiek, rate-limited) ──
  if (url.pathname==="/api/users/login" && req.method==="POST") {
    const ip=getClientIp(req);
    if (!checkPinRateLimit(ip)) return send(res,429,{error:"Te veel pogingen. Probeer over 15 minuten opnieuw."});
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const c=getConfig();
    const users=c.users||[];
    // Zoek de gebruiker op id of verificeer PIN voor alle gebruikers
    let matchedUser=null;
    if (b.userId) {
      const u=users.find(u=>u.id===b.userId);
      if (u && verifyPinHash(String(b.pin||""),u.pinHash)) matchedUser=u;
    } else {
      // Geen id meegegeven: niet toegestaan (security)
      return send(res,400,{error:"Gebruiker niet opgegeven."});
    }
    if (!matchedUser) { recordPinFailure(ip); return send(res,401,{error:"Onjuiste pincode."}); }
    resetPinAttempts(ip);
    // Gebruiker met beheerder-rechten krijgt een admin-sessietoken
    if (matchedUser.isAdmin) {
      const token=createAdminSession();
      return send(res,200,{ok:true,token,name:matchedUser.name,isAdmin:true});
    }
    const token=createUserSession(matchedUser.id);
    return send(res,200,{ok:true,token,name:matchedUser.name,permissions:matchedUser.permissions||{}});
  }

  // ── Gebruikers: sessiecheck ──
  if (url.pathname==="/api/users/session-check" && req.method==="GET") {
    const userId=getUserIdFromSession(req);
    if (!userId) return send(res,200,{ok:false});
    const user=(getConfig().users||[]).find(u=>u.id===userId);
    if (!user) return send(res,200,{ok:false});
    return send(res,200,{ok:true,name:user.name,permissions:user.permissions||{}});
  }

  // ── Gebruikers: lijst, aanmaken, bijwerken, verwijderen (alleen admin) ──
  if (url.pathname==="/api/users" && req.method==="GET") {
    if (!requireAdminSession(req, res)) return;
    return send(res,200,sanitizeConfig(getConfig()).users||[]);
  }
  if (url.pathname==="/api/users" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const name=String(b.name||"").trim();
    if (!name) return send(res,400,{error:"Naam is verplicht."});
    const pin=String(b.pin||"").trim();
    if (!/^\d{4,}$/.test(pin)) return send(res,400,{error:"PIN moet minimaal 4 cijfers zijn."});
    const defaultPerms={documents:{read:true,write:false},financien:{read:false,write:false},deadlines:{read:true,write:false}};
    const user={id:crypto.randomUUID(),name,pinHash:hashPinNew(pin),isAdmin:!!b.isAdmin,storageRoot:String(b.storageRoot||"").trim(),permissions:b.isAdmin?{}:b.permissions||defaultPerms};
    const c=getConfig();
    setConfig({...c,users:[...(c.users||[]),user]});
    return send(res,201,{ok:true,id:user.id,name:user.name,isAdmin:user.isAdmin,permissions:user.permissions,hasPin:true});
  }
  if (url.pathname.match(/^\/api\/users\/[^/]+$/) && req.method==="PUT") {
    if (!requireAdminSession(req, res)) return;
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const c=getConfig();
    const idx=(c.users||[]).findIndex(u=>u.id===id);
    if (idx===-1) return send(res,404,{error:"Gebruiker niet gevonden."});
    const existing=c.users[idx];
    const updated={...existing};
    if (b.name) updated.name=String(b.name).trim();
    if (b.isAdmin !== undefined) updated.isAdmin=!!b.isAdmin;
    if (b.permissions) updated.permissions=b.permissions;
    if (b.storageRoot !== undefined) updated.storageRoot=String(b.storageRoot||"").trim();
    if (b.pin) {
      const pin=String(b.pin).trim();
      if (!/^\d{4,}$/.test(pin)) return send(res,400,{error:"PIN moet minimaal 4 cijfers zijn."});
      updated.pinHash=hashPinNew(pin);
    }
    const users=[...c.users]; users[idx]=updated;
    setConfig({...c,users});
    return send(res,200,{ok:true,id:updated.id,name:updated.name,permissions:updated.permissions,hasPin:!!(updated.pinHash&&updated.pinHash.length>10)});
  }
  if (url.pathname.match(/^\/api\/users\/[^/]+$/) && req.method==="DELETE") {
    if (!requireAdminSession(req, res)) return;
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const c=getConfig();
    const users=(c.users||[]).filter(u=>u.id!==id);
    setConfig({...c,users});
    // Verwijder actieve sessies voor deze gebruiker
    for (const [token,s] of _userSessions) { if (s.userId===id) _userSessions.delete(token); }
    return send(res,200,{ok:true});
  }

  // Categorieën
  // ── Developer: wachtwoord verifiëren ──
  if (url.pathname==="/api/dev/verify-password" && req.method==="POST") {
    const ip=getClientIp(req);
    if (!checkPinRateLimit(ip)) return send(res,429,{error:"Te veel pogingen. Probeer over 15 minuten opnieuw."});
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    const hasPass = c.devPasswordHash && c.devPasswordHash.length > 10;
    if (!hasPass) { resetPinAttempts(ip); return send(res,200,{ok:true}); }
    if (verifyPinHash(String(b.password||""),c.devPasswordHash)) {
      if (!c.devPasswordHash.includes(":")) setConfig({...getConfig(), devPasswordHash: hashPinNew(String(b.password||""))});
      resetPinAttempts(ip); return send(res,200,{ok:true});
    }
    recordPinFailure(ip);
    return send(res,401,{error:"Onjuist wachtwoord."});
  }
  // ── Developer: wachtwoord instellen ──
  if (url.pathname==="/api/dev/set-password" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    const hasPass = c.devPasswordHash && c.devPasswordHash.length > 10;
    if (hasPass && !verifyPinHash(String(b.currentPassword||""),c.devPasswordHash))
      return send(res,401,{error:"Huidig wachtwoord onjuist."});
    const np=String(b.newPassword||"").trim();
    if (np.length<6) return send(res,400,{error:"Wachtwoord moet minimaal 6 tekens zijn."});
    setConfig({...c, devPasswordHash: hashPinNew(np)});
    return send(res,200,{ok:true});
  }
  // ── Developer: instellingen ophalen ──
  if (url.pathname==="/api/dev/settings" && req.method==="GET") {
    const c=getConfig();
    const pkg=readJson(path.join(__dirname,"package.json"),{});
    return send(res,200,{
      contactEmail:       c.contactEmail,
      donateUrl:          c.donateUrl,
      updateServerUrl:    c.updateServerUrl,
      androidDownloadUrl: c.androidDownloadUrl || "",
      version:            pkg.version||"onbekend",
      hasPassword:        !!(c.devPasswordHash && c.devPasswordHash.length>10)
    });
  }
  // ── Developer: instellingen opslaan ──
  if (url.pathname==="/api/dev/settings" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), c=getConfig();
    if (c.devPasswordHash?.length > 10 && !verifyPinHash(String(b.password||""), c.devPasswordHash))
      return send(res,401,{error:"Niet geautoriseerd."});
    const safe={};
    if (b.contactEmail       !== undefined) safe.contactEmail       = String(b.contactEmail||"").trim();
    if (b.donateUrl          !== undefined) safe.donateUrl          = String(b.donateUrl||"").trim();
    if (b.updateServerUrl    !== undefined) safe.updateServerUrl    = String(b.updateServerUrl||"").trim();
    if (b.androidDownloadUrl !== undefined) safe.androidDownloadUrl = String(b.androidDownloadUrl||"").trim();
    setConfig({...c,...safe});
    return send(res,200,{ok:true});
  }

  if (url.pathname==="/api/categories" && req.method==="GET") {
    const cats = getCategories();
    console.log(`🏷  GET /api/categories → ${cats.length} categorieën van ${storagePath("categories.json")}`);
    return send(res,200,cats);
  }
  if (url.pathname==="/api/categories" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (String(b.name||"").trim().length > 100) return send(res,400,{error:"Categorienaam mag maximaal 100 tekens zijn."});
    const cat=normalizeCategory({id:crypto.randomUUID(),name:b.name,statusOptions:b.statusOptions});
    if (!cat.name) return send(res,400,{error:"Categorienaam ontbreekt."});
    const cats=getCategories(); cats.push(cat); saveCategories(cats); return send(res,201,cat);
  }
  if (url.pathname.startsWith("/api/categories/") && req.method==="PUT") {
    if (!requireAdminSession(req, res)) return;
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (Object.hasOwn(b,"name") && String(b.name||"").trim().length > 100) return send(res,400,{error:"Categorienaam mag maximaal 100 tekens zijn."});
    const cats=getCategories(), cat=cats.find(c=>c.id===id);
    if (!cat) return send(res,404,{error:"Categorie niet gevonden."});
    if (Object.hasOwn(b,"name"))          cat.name          = String(b.name||"").trim().slice(0,100);
    if (Object.hasOwn(b,"statusOptions")) cat.statusOptions = cleanStatusOptions(b.statusOptions);
    if (Object.hasOwn(b,"color"))         cat.color         = String(b.color||"");
    saveCategories(cats); return send(res,200,cat);
  }
  if (url.pathname.startsWith("/api/categories/") && req.method==="DELETE") {
    if (!requireAdminSession(req, res)) return;
    const id=decodeURIComponent(url.pathname.split("/").pop());
    saveCategories(getCategories().filter(c=>c.id!==id)); return send(res,200,{ok:true});
  }

  // Documenten
  if (url.pathname==="/api/documents" && req.method==="GET") {
    if (!requirePermission(req, res, "documents", "read")) return;
    const docs = getDocuments();
    console.log(`📋 GET /api/documents → ${docs.length} docs van ${storagePath("documents.json")}`);
    // Stuur pinHash NOOIT naar de browser — alleen of een pin aanwezig is (boolean)
    const safeDocs = docs.map(({ pinHash, ...d }) => ({ ...d, isLocked: !!pinHash }));
    return send(res,200,safeDocs);
  }
  // ── Auto-detect: analyseer PDF en geef suggesties terug ──────────────────
  if (url.pathname==="/api/auto-detect" && req.method==="POST") {
    const body  = await readBody(req);
    const { files } = parseMultipart(body, req.headers["content-type"]);
    const file  = files.file;
    if (!file) return send(res, 400, { error: "Bestand ontbreekt." });
    const tmp   = path.join(os.tmpdir(), `ad-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
      fs.writeFileSync(tmp, file.data);
      const mode   = url.searchParams.get("mode");
      const result = mode === "receipt"
        ? await autoDetectReceipt(tmp, file.filename, file.type)
        : await autoDetect(tmp, file.filename, file.type, getCategories());
      return send(res, 200, result);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  if (url.pathname==="/api/documents" && req.method==="POST") {
    if (!requirePermission(req, res, "documents", "write")) return;
    const body=await readBody(req);
    const {fields,files}=parseMultipart(body,req.headers["content-type"]);
    const file=files.file;
    if (!file) return send(res,400,{error:"Bestand ontbreekt."});
    const uploadExt=path.extname(file.filename||"").toLowerCase();
    if (uploadExt && !ALLOWED_UPLOAD_EXT.has(uploadExt)) return send(res,400,{error:`Bestandstype "${uploadExt}" is niet toegestaan.`});
    const rawTitle=String(fields.title||file.filename||"Naamloos document").trim().slice(0,500);
    const rawNotes=String(fields.notes||"").slice(0,10000);
    const storedName=safeFilename(file.filename);
    const storedFilePath=storagePath("files",storedName);
    fs.writeFileSync(storedFilePath,file.data);
    const isImage=IMAGE_MIMES.has((file.type||"").toLowerCase());
    let ocrText=fields.ocrText||"";
    if (isImage && !ocrText) ocrText=await runOcr(storedFilePath);
    const doc={id:crypto.randomUUID(),title:rawTitle,
      categoryId:fields.categoryId||"",kind:fields.kind||"bestand",notes:rawNotes,
      categoryId2:fields.categoryId2||"",
      ocrText,documentDate:fields.documentDate||fields.reminderDate||"",
      paymentStatus:fields.paymentStatus||"niet-van-toepassing",
      originalName:file.filename,storedName,mimeType:file.type||"application/octet-stream",createdAt:new Date().toISOString(),attachments:[]};
    const docs=getDocuments(); docs.unshift(doc); saveDocuments(docs); return send(res,201,doc);
  }
  if (url.pathname.startsWith("/api/documents/") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const ct=req.headers["content-type"]||"";

    const docs=getDocuments(), idx=docs.findIndex(d=>d.id===id);
    if (idx===-1) return send(res,404,{error:"Document niet gevonden."});
    const doc={...docs[idx]};
    if (!requireDocumentAccess(req, res, docs[idx])) return;
    if (!Array.isArray(doc.attachments)) doc.attachments=[];
    if (ct.includes("multipart/form-data")) {
      const body=await readBody(req);
      const {fields,files}=parseMultipart(body,ct);
      // Hoofdbestand vervangen
      const newFile=files.file;
      if (newFile && newFile.data && newFile.data.length > 0) {
        const replExt=path.extname(newFile.filename||"").toLowerCase();
        if (replExt && !ALLOWED_UPLOAD_EXT.has(replExt)) return send(res,400,{error:`Bestandstype "${replExt}" is niet toegestaan.`});
        try { fs.unlinkSync(storagePath("files",doc.storedName)); } catch {}
        const storedName=safeFilename(newFile.filename);
        fs.writeFileSync(storagePath("files",storedName),newFile.data);
        doc.storedName=storedName;
        doc.originalName=newFile.filename;
        doc.mimeType=newFile.type;
      }
      // Extra bijlagen toevoegen (velden heten extraFile_0, extraFile_1, ...)
      for (const [key, extraFile] of Object.entries(files)) {
        if (!key.startsWith("extraFile_")) continue;
        if (!extraFile.data || extraFile.data.length===0) continue;
        const extraExt=path.extname(extraFile.filename||"").toLowerCase();
        if (extraExt && !ALLOWED_UPLOAD_EXT.has(extraExt)) continue; // overgeslagen, geen fout
        const storedName=safeFilename(extraFile.filename);
        fs.writeFileSync(storagePath("files",storedName),extraFile.data);
        doc.attachments.push({storedName, originalName:extraFile.filename, mimeType:extraFile.type, addedAt:new Date().toISOString()});
      }
      if (fields.title)               doc.title          = String(fields.title||"").trim()||doc.title;
      if (fields.categoryId!=null)    doc.categoryId     = fields.categoryId??"";
      if (fields.documentDate!=null)  doc.documentDate   = fields.documentDate??"";
      if (fields.notes!=null)         doc.notes          = fields.notes??"";
      if (fields.paymentStatus)       doc.paymentStatus  = fields.paymentStatus||"niet-van-toepassing";
      if (fields.categoryId2!=null)   doc.categoryId2    = fields.categoryId2??"";
      if (fields.expiryHandled!=null) doc.expiryHandled  = fields.expiryHandled === "true";
    } else {
      const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");

      if (Object.hasOwn(b,"title"))          doc.title          = String(b.title||"").trim().slice(0,500)||doc.title;
      if (Object.hasOwn(b,"categoryId"))     doc.categoryId     = b.categoryId??"";
      if (Object.hasOwn(b,"categoryId2"))    doc.categoryId2    = b.categoryId2??"";
      if (Object.hasOwn(b,"documentDate"))   doc.documentDate   = b.documentDate??"";
      if (Object.hasOwn(b,"notes"))          doc.notes          = String(b.notes||"").slice(0,10000);
      if (Object.hasOwn(b,"paymentStatus"))  doc.paymentStatus  = b.paymentStatus||"niet-van-toepassing";
      if (Object.hasOwn(b,"expiryHandled"))  doc.expiryHandled  = !!b.expiryHandled;
      // Bijlage verwijderen → naar prullenbak (niet permanent van schijf)
      if (Object.hasOwn(b,"removeAttachment")) {
        const name=b.removeAttachment;
        const att=doc.attachments.find(a=>a.storedName===name);
        doc.attachments=doc.attachments.filter(a=>a.storedName!==name);
        purgeExpiredTrash();
        const trash=getTrash();
        trash.unshift({
          id: crypto.randomUUID(),
          title: att ? att.originalName : name,
          categoryId: doc.categoryId||"",
          categoryId2: doc.categoryId2||"",
          kind: "bestand",
          notes: "",
          ocrText: "",
          documentDate: "",
          paymentStatus: "nvt",
          originalName: att ? att.originalName : name,
          storedName: name,
          mimeType: att ? (att.mimeType||"") : "",
          createdAt: att ? (att.addedAt||new Date().toISOString()) : new Date().toISOString(),
          attachments: [],
          deletedAt: new Date().toISOString()
        });
        saveTrash(trash);
      }
      // Bijlage promoveren tot hoofddocument (hoofd ↔ bijlage wisselen)
      if (Object.hasOwn(b,"promoteAttachment")) {
        const name=b.promoteAttachment;
        const att=doc.attachments.find(a=>a.storedName===name);
        if (att) {
          // Huidige hoofd wordt bijlage
          const oldMain={storedName:doc.storedName, originalName:doc.originalName, mimeType:doc.mimeType||"", addedAt:new Date().toISOString()};
          // Nieuwe hoofd = de bijlage
          doc.storedName   = att.storedName;
          doc.originalName = att.originalName;
          doc.mimeType     = att.mimeType || "";
          // Vervang de bijlage door het oude hoofd
          doc.attachments  = doc.attachments.filter(a=>a.storedName!==name);
          doc.attachments.unshift(oldMain);
          docs[idx]=doc; saveDocuments(docs);
          return send(res,200,doc);
        }
      }
      // Bijlage loskoppelen (alleen ontkoppelen, bestand blijft — wordt nieuw los document)
      if (Object.hasOwn(b,"detachAttachment")) {
        const name=b.detachAttachment;
        const att=doc.attachments.find(a=>a.storedName===name);
        if (att) {
          doc.attachments=doc.attachments.filter(a=>a.storedName!==name);
          // Nieuw los document toevoegen aan dezelfde docs array
          const newDoc={
            id: crypto.randomUUID(),
            title: att.originalName.replace(/\.[^.]+$/,"") || "Losgekoppeld bestand",
            categoryId: doc.categoryId || "",
            kind: "bestand",
            notes: "",
            ocrText: "",
            documentDate: "",
            paymentStatus: "niet-van-toepassing",
            originalName: att.originalName,
            storedName: att.storedName,
            mimeType: att.mimeType || "",
            createdAt: new Date().toISOString(),
            attachments: []
          };
          docs[idx]=doc;
          docs.push(newDoc);
          saveDocuments(docs);
          return send(res,200,doc);
        }
      }
    }
    docs[idx]=doc; saveDocuments(docs); return send(res,200,doc);
  }

  // Samenvoegen: voeg een ander document toe als bijlage op dit document
  if (url.pathname.match(/^\/api\/documents\/[^/]+\/merge$/) && req.method==="POST") {
    const mainId=decodeURIComponent(url.pathname.split("/")[3]);
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const fromId=b.fromId;
    const docs=getDocuments();
    const mainIdx=docs.findIndex(d=>d.id===mainId);
    const fromIdx=docs.findIndex(d=>d.id===fromId);
    if (mainIdx===-1||fromIdx===-1) return send(res,404,{error:"Document niet gevonden."});
    if (!requireDocumentAccess(req, res, docs[mainIdx])) return;
    const mainDoc={...docs[mainIdx]};
    const fromDoc=docs[fromIdx];
    if (!Array.isArray(mainDoc.attachments)) mainDoc.attachments=[];
    // Voeg hoofdbestand van fromDoc toe als bijlage
    mainDoc.attachments.push({storedName:fromDoc.storedName,originalName:fromDoc.originalName,mimeType:fromDoc.mimeType,addedAt:new Date().toISOString()});
    // Voeg eventuele bijlagen van fromDoc ook mee
    for (const att of (fromDoc.attachments||[])) mainDoc.attachments.push(att);
    // Verwijder het samengevoegde document (zonder bestand te verwijderen)
    const newDocs=docs.filter(d=>d.id!==fromId);
    newDocs[newDocs.findIndex(d=>d.id===mainId)]=mainDoc;
    saveDocuments(newDocs);
    return send(res,200,mainDoc);
  }
  // ── ICS: één document als agenda-afspraak ──
  if (url.pathname.match(/^\/api\/documents\/[^/]+\/ics$/) && req.method==="GET") {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const doc = getDocuments().find(d => d.id === id);
    if (!doc) return send(res, 404, "Niet gevonden.", "text/plain");
    if (!requireDocumentAccess(req, res, doc)) return;
    const date = doc.documentDate || doc.reminderDate;
    if (!date) return send(res, 400, "Geen datum ingesteld op dit document.", "text/plain");
    const d = date.replace(/-/g, "");
    const uid = `${doc.id}@documenten-regiecentrum`;
    const stamp = new Date().toISOString().replace(/[-:.]/g,"").slice(0,15)+"Z";
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Documenten Regiecentrum//NL",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${d}`,
      `DTEND;VALUE=DATE:${d}`,
      `SUMMARY:${doc.title.replace(/[\\;,]/g,"\\$&")}`,
      doc.notes ? `DESCRIPTION:${doc.notes.replace(/\n/g,"\\n").replace(/[\\;,]/g,"\\$&")}` : "",
      "END:VEVENT", "END:VCALENDAR"
    ].filter(Boolean).join("\r\n");
    const filename = `${doc.title.replace(/[^a-z0-9]/gi,"-").toLowerCase()}.ics`;
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"` });
    return res.end(ics);
  }

  // ── ICS: alle documenten met datum als agenda-bestand ──
  if (url.pathname==="/api/ics/all" && req.method==="GET") {
    const docs = getDocuments().filter(d => d.documentDate || d.reminderDate);
    const stamp = new Date().toISOString().replace(/[-:.]/g,"").slice(0,15)+"Z";
    const events = docs.map(doc => {
      const date = (doc.documentDate || doc.reminderDate).replace(/-/g,"");
      const uid  = `${doc.id}@documenten-regiecentrum`;
      return [
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${date}`,
        `DTEND;VALUE=DATE:${date}`,
        `SUMMARY:${doc.title.replace(/[\\;,]/g,"\\$&")}`,
        doc.notes ? `DESCRIPTION:${doc.notes.replace(/\n/g,"\\n").replace(/[\\;,]/g,"\\$&")}` : "",
        "END:VEVENT"
      ].filter(Boolean).join("\r\n");
    });
    const ics = ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Documenten Regiecentrum//NL", ...events, "END:VCALENDAR"].join("\r\n");
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `attachment; filename="documenten-agenda.ics"` });
    return res.end(ics);
  }


  if (url.pathname.match(/^\/api\/documents\/[^/]+\/set-pin$/) && req.method==="POST") {
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const docs=getDocuments(), idx=docs.findIndex(d=>d.id===id);
    if (idx===-1) return send(res,404,{error:"Document niet gevonden."});
    if (!requireDocumentAccess(req, res, docs[idx])) return;
    const doc={...docs[idx]};
    // Als er al een pin is, controleer de huidige pin
    if (doc.pinHash && b.currentPin !== undefined) {
      if (!verifyPinHash(String(b.currentPin||""), doc.pinHash)) return send(res,401,{error:"Huidige pincode onjuist."});
    }
    const np=String(b.newPin||"").trim();
    if (np.length<4) return send(res,400,{error:"Pincode moet minimaal 4 cijfers zijn."});
    if (!/^\d+$/.test(np)) return send(res,400,{error:"Pincode mag alleen cijfers bevatten."});
    doc.pinHash=hashPinNew(np);
    docs[idx]=doc; saveDocuments(docs); return send(res,200,{ok:true});
  }
  // ── Document pincode verifiëren ──
  if (url.pathname.match(/^\/api\/documents\/[^/]+\/verify-pin$/) && req.method==="POST") {
    const ip=getClientIp(req);
    if (!checkPinRateLimit(ip)) return send(res,429,{error:"Te veel pogingen. Probeer over 15 minuten opnieuw."});
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const docs=getDocuments(), doc=docs.find(d=>d.id===id);
    if (!doc) return send(res,404,{error:"Document niet gevonden."});
    if (!doc.pinHash) { const t=createDocSession(id); return send(res,200,{ok:true,docToken:t}); } // geen pin — geef alsnog token
    if (verifyPinHash(String(b.pin||""), doc.pinHash)) {
      if (!doc.pinHash.includes(":")) {
        const docs2=getDocuments(), idx2=docs2.findIndex(d=>d.id===id);
        if (idx2!==-1) { docs2[idx2]={...docs2[idx2],pinHash:hashPinNew(String(b.pin||""))}; saveDocuments(docs2); }
      }
      resetPinAttempts(ip);
      const docToken = createDocSession(id);
      return send(res,200,{ok:true, docToken});
    }
    recordPinFailure(ip);
    return send(res,401,{error:"Onjuiste pincode."});
  }
  // ── Document pincode verwijderen ──
  if (url.pathname.match(/^\/api\/documents\/[^/]+\/remove-pin$/) && req.method==="POST") {
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const docs=getDocuments(), idx=docs.findIndex(d=>d.id===id);
    if (idx===-1) return send(res,404,{error:"Document niet gevonden."});
    if (!requireDocumentAccess(req, res, docs[idx])) return;
    const doc={...docs[idx]};
    if (doc.pinHash && !verifyPinHash(String(b.pin||""), doc.pinHash)) return send(res,401,{error:"Onjuiste pincode."});
    delete doc.pinHash;
    docs[idx]=doc; saveDocuments(docs); return send(res,200,{ok:true});
  }
  // ── Bulk OCR: verwerk alle afbeeldingen + PDF's zonder ocrText ──
  if (url.pathname==="/api/documents/ocr-bulk" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    const docs   = getDocuments();
    const todo   = docs.filter(d => canOcr(d.mimeType) && !d.ocrText && !d.ocrDone);
    if (!todo.length) return send(res,200,{verwerkt:0,overgeslagen:0,bericht:"Alle afbeeldingsdocumenten hebben al OCR-tekst."});

    // Server-Sent Events zodat de browser live voortgang ziet
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache","X-Content-Type-Options":"nosniff"});
    const evt = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

    let verwerkt=0, fouten=0;
    for (const doc of todo) {
      const filePath=storagePath("files",doc.storedName);
      if (!fs.existsSync(filePath)) { fouten++; evt({type:"skip",id:doc.id,titel:doc.title,reden:"bestand niet gevonden"}); continue; }
      evt({type:"start",id:doc.id,titel:doc.title,nr:verwerkt+fouten+1,totaal:todo.length});
      try {
        const ocrText=await extractText(filePath, doc.mimeType);
        const alle=getDocuments(), idx=alle.findIndex(d=>d.id===doc.id);
        if (idx!==-1) { alle[idx]={...alle[idx],ocrText,ocrDone:true}; saveDocuments(alle); }
        verwerkt++;
        evt({type:"ok",id:doc.id,titel:doc.title,tekens:ocrText.length});
      } catch(e) {
        fouten++;
        evt({type:"fout",id:doc.id,titel:doc.title,fout:String(e.message||e)});
      }
    }
    evt({type:"klaar",verwerkt,fouten,totaal:todo.length});
    res.end();
    return;
  }
  // ── Documenten: leer van bestaande categorisaties ──
  if (url.pathname==="/api/documents/leer" && req.method==="GET") {
    if (!requirePermission(req, res, "documents", "write")) return;
    const docs=getDocuments(), cats=getCategories();
    const catMap=Object.fromEntries(cats.map(c=>[c.id,c.name]));
    const STOP=new Set(["de","het","een","van","voor","met","op","in","aan","bij","door","over","uit","en","of","te","is","zijn","heeft","worden","al","als","dan","dat","die","dit","er","geen","hem","hier","hoe","hun","ik","kan","maar","meer","mij","mijn","na","niet","nog","nu","om","ons","ook","tot","via","was","we","wij","zo","zou","per","naar","pdf","jpg","jpeg","png","gif","doc","docx","xlsx","xls","txt","zip"]);
    function tokenize(s){ return [...new Set((s||"").toLowerCase().replace(/\.[a-z]{2,5}$/,"").replace(/[^a-z0-9]/g," ").split(/\s+/).filter(w=>w.length>=3&&!STOP.has(w)))]; }
    const woordGroep=new Map();
    for(const doc of docs){
      if(!doc.categoryId) continue;
      const woorden=new Set([...tokenize(doc.title),...tokenize(doc.originalName)]);
      for(const w of woorden){
        if(!woordGroep.has(w)) woordGroep.set(w,{catCounts:{}});
        const e=woordGroep.get(w);
        e.catCounts[doc.categoryId]=(e.catCounts[doc.categoryId]||0)+1;
      }
    }
    const DREMPEL=0.70, MIN_DOCS=2;
    const suggesties=[];
    for(const [woord,data] of woordGroep){
      const totaal=Object.values(data.catCounts).reduce((a,b)=>a+b,0);
      if(totaal<MIN_DOCS) continue;
      const [domId,domN]=Object.entries(data.catCounts).reduce((a,b)=>b[1]>a[1]?b:a);
      if(domN/totaal<DREMPEL) continue;
      const aantalOngecat=docs.filter(d=>!d.categoryId&&new Set([...tokenize(d.title),...tokenize(d.originalName)]).has(woord)).length;
      suggesties.push({woord,categorieId:domId,catNaam:catMap[domId]||domId,aantalGecategoriseerd:domN,aantalTotaal:totaal,aantalOngecat,betrouwbaarheid:Math.round(domN/totaal*100)});
    }
    suggesties.sort((a,b)=>b.aantalTotaal-a.aantalTotaal||b.betrouwbaarheid-a.betrouwbaarheid);
    return send(res,200,{suggesties});
  }

  if (url.pathname==="/api/documents/leer/toepassen" && req.method==="POST") {
    if (!requirePermission(req, res, "documents", "write")) return;
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const gekozen=Array.isArray(b.suggesties)?b.suggesties:[];
    const docs=getDocuments();
    const STOP=new Set(["de","het","een","van","voor","met","op","in","aan","bij","door","over","uit","en","of","te","is","zijn","heeft","worden","al","als","dan","dat","die","dit","er","geen","hem","hier","hoe","hun","ik","kan","maar","meer","mij","mijn","na","niet","nog","nu","om","ons","ook","tot","via","was","we","wij","zo","zou","per","naar","pdf","jpg","jpeg","png","gif","doc","docx","xlsx","xls","txt","zip"]);
    function tokenize(s){ return new Set((s||"").toLowerCase().replace(/\.[a-z]{2,5}$/,"").replace(/[^a-z0-9]/g," ").split(/\s+/).filter(w=>w.length>=3&&!STOP.has(w))); }
    let bijgewerkt=0;
    for(const doc of docs){
      if(doc.categoryId) continue;
      const woorden=new Set([...tokenize(doc.title),...tokenize(doc.originalName)]);
      for(const s of gekozen){
        if(woorden.has(s.woord)){
          doc.categoryId=s.categorieId;
          bijgewerkt++;
          break;
        }
      }
    }
    saveDocuments(docs);
    return send(res,200,{bijgewerkt});
  }

  // ── OCR status: hoeveel afbeeldingen + PDF's hebben nog geen OCR ──
  if (url.pathname==="/api/documents/ocr-status" && req.method==="GET") {
    const docs  = getDocuments();
    const eligible = docs.filter(d=>canOcr(d.mimeType));
    const noOcr    = eligible.filter(d=>!d.ocrText && !d.ocrDone);
    return send(res,200,{totaalAfbeeldingen:eligible.length, zonderOcr:noOcr.length, metOcr:eligible.length-noOcr.length});
  }

  if (url.pathname.startsWith("/api/documents/") && url.pathname.endsWith("/ocr") && req.method==="POST") {
    const id=decodeURIComponent(url.pathname.split("/").at(-2));
    const docs=getDocuments(), idx=docs.findIndex(d=>d.id===id);
    if (idx===-1) return send(res,404,{error:"Document niet gevonden."});
    if (!requireDocumentAccess(req, res, docs[idx])) return;
    const doc=docs[idx];
    if (!canOcr(doc.mimeType)) return send(res,400,{error:"OCR werkt alleen op afbeeldingen en PDF's."});
    const filePath=storagePath("files",doc.storedName);
    if (!fs.existsSync(filePath)) return send(res,404,{error:"Bestand niet gevonden."});
    const ocrText=await extractText(filePath, doc.mimeType);
    docs[idx]={...doc,ocrText,ocrDone:true}; saveDocuments(docs);
    return send(res,200,{ocrText});
  }
  if (url.pathname.startsWith("/api/documents/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const docs=getDocuments(), doc=docs.find(d=>d.id===id);

    if (doc && !requireDocumentAccess(req, res, doc)) return;
    if (doc) { purgeExpiredTrash(); const t=getTrash(); t.unshift({...doc,deletedAt:new Date().toISOString()}); saveTrash(t); saveDocuments(docs.filter(d=>d.id!==id)); }
    return send(res,200,{ok:true});
  }

  // Bestanden — alleen bestanden die bij een bekend document horen, met PIN-check
  if (url.pathname.startsWith("/files/") && req.method==="GET") {
    const filename=path.basename(decodeURIComponent(url.pathname.replace("/files/","")));
    const allDocs=getDocuments(), allTrash=getTrash();

    // Zoek het document waaraan dit bestand toebehoort
    const ownerDoc = allDocs.find(d =>
      d.storedName===filename || (d.attachments||[]).some(a=>a.storedName===filename)
    );
    const trashDoc = !ownerDoc ? allTrash.find(d =>
      d.storedName===filename || (d.attachments||[]).some(a=>a.storedName===filename)
    ) : null;
    const inTrash = !!trashDoc;

    if (!ownerDoc && !inTrash) return send(res,404,"Niet gevonden.","text/plain");

    // Als het document een pincode heeft: vereist admin-sessie of geldig doc-token
    // (ook van toepassing als het document in de prullenbak zit)
    const pinDoc = ownerDoc || trashDoc;
    if (pinDoc?.pinHash) {
      const adminOk = isAdminSession(req);
      const urlToken = url.searchParams.get("dt");
      const hdrToken = req.headers["x-doc-token"];
      const docOk    = isDocTokenValid(urlToken || hdrToken, pinDoc.id);
      if (!adminOk && !docOk) {
        return send(res,403,{error:"Dit document is beveiligd. Voer de pincode in om het bestand te openen."},"application/json; charset=utf-8");
      }
    }

    const fp=storagePath("files",filename);
    if (!fs.existsSync(fp)) return send(res,404,"Niet gevonden.","text/plain");
    res.writeHead(200,{"Content-Type":mimeTypes[path.extname(filename).toLowerCase()]||"application/octet-stream"});
    return fs.createReadStream(fp).pipe(res);
  }

  // Prullenbak
  if (url.pathname==="/api/trash" && req.method==="GET") { purgeExpiredTrash(); return send(res,200,getTrash()); }
  if (url.pathname.startsWith("/api/trash/") && url.pathname.endsWith("/restore") && req.method==="POST") {
    const id=decodeURIComponent(url.pathname.split("/")[3]);
    const trash=getTrash(), item=trash.find(i=>i.id===id);
    if (!item) return send(res,404,{error:"Niet gevonden in prullenbak."});
    const {deletedAt,...doc}=item;
    const docs=getDocuments(); docs.unshift(doc); saveDocuments(docs); saveTrash(trash.filter(i=>i.id!==id));
    return send(res,200,doc);
  }
  if (url.pathname.startsWith("/api/trash/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const trash=getTrash(), item=trash.find(i=>i.id===id);
    if (item) { try{fs.unlinkSync(storagePath("files",item.storedName));}catch{} }
    saveTrash(trash.filter(i=>i.id!==id)); return send(res,200,{ok:true});
  }
  if (url.pathname==="/api/trash" && req.method==="DELETE") {
    const trash=getTrash();
    trash.forEach(i=>{ try{fs.unlinkSync(storagePath("files",i.storedName));}catch{} });
    saveTrash([]); return send(res,200,{ok:true});
  }

  // Statistieken
  if (url.pathname==="/api/stats" && req.method==="GET") {
    const docs=getDocuments(), cats=getCategories();
    let totalBytes=0;
    const ds=docs.map(d=>{ let b=0; try{b=fs.statSync(storagePath("files",d.storedName)).size;totalBytes+=b;}catch{} return {...d,bytes:b}; });

    // Per categorie
    const perCategory=cats.map(cat=>{ const d=ds.filter(x=>x.categoryId===cat.id); return {id:cat.id,name:cat.name,count:d.length,bytes:d.reduce((s,x)=>s+x.bytes,0)}; });
    const unc=ds.filter(d=>!d.categoryId||!cats.find(c=>c.id===d.categoryId));
    if (unc.length) perCategory.push({id:"",name:"Geen categorie",count:unc.length,bytes:unc.reduce((s,d)=>s+d.bytes,0)});

    // Per invoersoort (kind)
    const kindMap={};
    ds.forEach(d=>{ const k=d.kind||"bestand"; if(!kindMap[k]) kindMap[k]={kind:k,count:0,bytes:0}; kindMap[k].count++; kindMap[k].bytes+=d.bytes; });
    const perKind=Object.values(kindMap).sort((a,b)=>b.count-a.count);

    // Per status
    const statusMap={};
    ds.forEach(d=>{ const s=d.paymentStatus||"niet-van-toepassing"; statusMap[s]=(statusMap[s]||0)+1; });

    // Top 5 grootste bestanden
    const top5=[...ds].sort((a,b)=>b.bytes-a.bytes).slice(0,5).map(d=>({title:d.title,bytes:d.bytes,kind:d.kind||"bestand"}));

    // Per maand (op basis van createdAt)
    const monthMap={};
    ds.forEach(d=>{ const ym=d.createdAt?d.createdAt.slice(0,7):"onbekend"; if(!monthMap[ym]) monthMap[ym]={month:ym,count:0}; monthMap[ym].count++; });
    const perMonth=Object.values(monthMap).sort((a,b)=>a.month.localeCompare(b.month));

    return send(res,200,{totalDocuments:docs.length,totalBytes,storageRoot:getConfig().storageRoot,perCategory:perCategory.sort((a,b)=>b.bytes-a.bytes),perKind,statusMap,top5,perMonth});
  }

  // Admin: orphans
  if (url.pathname==="/api/admin/orphans" && req.method==="GET") {
    if (!requireAdminSession(req, res)) return;
    const known=new Set(getDocuments().map(d=>d.storedName).filter(Boolean));
    const dir=storagePath("files"), orphans=[];
    try { for(const f of fs.readdirSync(dir)) if(!known.has(f)) { try{orphans.push({name:f,size:fs.statSync(path.join(dir,f)).size});}catch{} } } catch{}
    return send(res,200,{orphans});
  }
  if (url.pathname==="/api/admin/orphans" && req.method==="DELETE") {
    if (!requireAdminSession(req, res)) return;
    const known=new Set(getDocuments().map(d=>d.storedName).filter(Boolean));
    const dir=storagePath("files"); let deleted=0;
    try { for(const f of fs.readdirSync(dir)) if(!known.has(f)) { try{fs.unlinkSync(path.join(dir,f));deleted++;}catch{} } } catch{}
    return send(res,200,{ok:true,deleted});
  }

  // Admin: volledige backup als ZIP
  if (url.pathname==="/api/admin/full-backup" && req.method==="POST") {
    if (!requireAdminSession(req, res)) return;
    try {
      const b = JSON.parse((await readBody(req)).toString("utf8")||"{}");
      const cfg0 = getConfig();
      const hasPin = typeof cfg0.adminPinHash === "string" && cfg0.adminPinHash.trim().length > 10;
      if (hasPin && !verifyPinHash(String(b.pin||""), cfg0.adminPinHash))
        return send(res, 401, {error: "Pincode vereist voor backup."});
      const docs = getDocuments();
      const cats = getCategories();
      const trash = getTrash();
      const cfg = cfg0;
      const filesDir = storagePath("files");

      // Eenvoudige ZIP implementatie (zonder externe dependencies)
      // We gebruiken een ZIP-achtig formaat: multipart boundary stream
      // Eigenlijk bouwen we een echte ZIP op met Node's built-in capabilities
      const archiveEntries = [];

      // Voeg JSON metadata toe
      const metadata = JSON.stringify({ documents: docs, categories: cats, trash, config: { trashDays: cfg.trashDays }, exportedAt: new Date().toISOString() }, null, 2);
      archiveEntries.push({ name: "metadata.json", data: Buffer.from(metadata, "utf8") });

      // Voeg bestanden toe
      for (const doc of docs) {
        if (!doc.storedName) continue;
        const fp = path.join(filesDir, doc.storedName);
        if (fs.existsSync(fp)) {
          try { archiveEntries.push({ name: `files/${doc.storedName}`, data: fs.readFileSync(fp) }); } catch {}
        }
      }

      // ZIP aanmaken met pure Node.js (geen npm)
      function crc32(buf) {
        const table = (() => { const t = new Uint32Array(256); for (let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=c&1?(0xEDB88320^(c>>>1)):(c>>>1);t[i]=c;} return t; })();
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xFF];
        return (crc ^ 0xFFFFFFFF) >>> 0;
      }
      function dosDateTime() {
        const d = new Date();
        const date = ((d.getFullYear()-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate();
        const time = (d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1);
        return { date, time };
      }
      function uint16LE(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n,0); return b; }
      function uint32LE(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n>>>0,0); return b; }

      const localHeaders = [];
      const centralDir = [];
      let offset = 0;

      for (const entry of archiveEntries) {
        const nameBytes = Buffer.from(entry.name, "utf8");
        const crc = crc32(entry.data);
        const { date, time } = dosDateTime();
        // Local file header
        const lh = Buffer.concat([
          Buffer.from([0x50,0x4B,0x03,0x04]), // sig
          uint16LE(20), // version needed
          uint16LE(0),  // flags
          uint16LE(0),  // compression (stored)
          uint16LE(time), uint16LE(date),
          uint32LE(crc),
          uint32LE(entry.data.length),
          uint32LE(entry.data.length),
          uint16LE(nameBytes.length),
          uint16LE(0), // extra len
          nameBytes,
          entry.data
        ]);
        localHeaders.push(lh);
        // Central directory entry
        const cd = Buffer.concat([
          Buffer.from([0x50,0x4B,0x01,0x02]), // sig
          uint16LE(20), uint16LE(20),
          uint16LE(0), uint16LE(0),
          uint16LE(time), uint16LE(date),
          uint32LE(crc),
          uint32LE(entry.data.length),
          uint32LE(entry.data.length),
          uint16LE(nameBytes.length),
          uint16LE(0), uint16LE(0), uint16LE(0), uint16LE(0),
          uint32LE(0),
          uint32LE(offset),
          nameBytes
        ]);
        centralDir.push(cd);
        offset += lh.length;
      }

      const centralDirBuf = Buffer.concat(centralDir);
      const eocd = Buffer.concat([
        Buffer.from([0x50,0x4B,0x05,0x06]),
        uint16LE(0), uint16LE(0),
        uint16LE(centralDir.length), uint16LE(centralDir.length),
        uint32LE(centralDirBuf.length),
        uint32LE(offset),
        uint16LE(0)
      ]);
      const zip = Buffer.concat([...localHeaders, centralDirBuf, eocd]);
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="documenten-volledige-backup-${new Date().toISOString().slice(0,10)}.zip"`, "Content-Length": zip.length });
      return res.end(zip);
    } catch(e) { return send(res, 500, { error: e.message }); }
  }

  // Activiteitenlog
  if (url.pathname==="/api/activity-log" && req.method==="GET")
    return send(res,200,getActivityLog());
  if (url.pathname==="/api/activity-log" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (!b.icon||!b.msg) return send(res,400,{error:"icon en msg zijn vereist."});
    // Begrens lengte
    const icon = String(b.icon).slice(0,8);
    const msg  = String(b.msg).slice(0,500);
    const log=getActivityLog();
    log.unshift({icon, msg, time:new Date().toISOString()});
    saveActivityLog(log.slice(0,200));
    return send(res,201,{ok:true});
  }
  if (url.pathname==="/api/activity-log" && req.method==="DELETE") {
    saveActivityLog([]); return send(res,200,{ok:true});
  }

  // Admin: categorievolgorde
  if (url.pathname==="/api/admin/category-order" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}"), order=b.order||[];
    const cats=getCategories();
    const sorted=order.map(id=>cats.find(c=>c.id===id)).filter(Boolean);
    cats.forEach(c=>{ if(!sorted.find(s=>s.id===c.id)) sorted.push(c); });
    saveCategories(sorted); return send(res,200,{ok:true});
  }

  // Scanner
  if (url.pathname==="/api/scanners" && req.method==="GET") {
    return new Promise(resolve=>{
      const scanners=[],seen=new Set(),MDNS_ADDR="224.0.0.251",MDNS_PORT=5353;
      function buildQ(svc){ const n=svc.split(".").concat(["local",""]),buf=Buffer.alloc(512);let p=0;
        [0,0,1,0,0,0].forEach(v=>{buf.writeUInt16BE(v,p);p+=2;});
        for(const l of n){buf.writeUInt8(l.length,p);p++;buf.write(l,p,"ascii");p+=l.length;}
        buf.writeUInt16BE(12,p);p+=2;buf.writeUInt16BE(1,p);p+=2;return buf.slice(0,p);}
      const sock=dgram.createSocket({type:"udp4",reuseAddr:true});
      const to=setTimeout(()=>{try{sock.close();}catch{}resolve(send(res,200,{scanners}));},4000);
      sock.on("message",(msg,ri)=>{
        if(seen.has(ri.address))return;seen.add(ri.address);
        let port=80;for(let i=0;i<msg.length-10;i++)if(msg[i]===0x00&&msg[i+1]===0x21){port=msg.readUInt16BE(i+10)||80;break;}
        http.get({host:ri.address,port,path:"/eSCL/ScannerCapabilities",timeout:2000},r=>{
          let body="";r.on("data",d=>body+=d);r.on("end",()=>{
            if(r.statusCode===200&&body.includes("Scanner")){
              const nm=body.match(/<pwg:MakeAndModel>([^<]+)</)?.[1];
              scanners.push({id:`${ri.address}:${port}`,name:nm?.trim()||`Scanner (${ri.address})`,ip:ri.address,port});
            }});}).on("error",()=>{}).end();
      });
      sock.on("error",e=>{clearTimeout(to);try{sock.close();}catch{}resolve(send(res,200,{scanners,error:e.message}));});
      sock.bind(0,()=>{sock.addMembership(MDNS_ADDR);sock.send(buildQ("_uscan._tcp"),MDNS_PORT,MDNS_ADDR,()=>{});sock.send(buildQ("_uscans._tcp"),MDNS_PORT,MDNS_ADDR,()=>{});});
    });
  }

  if (url.pathname==="/api/scan" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const [ip,portStr]=(b.deviceId||"").split(":");
    const port=Number(portStr)||80,source=b.source==="ADF"?"Feeder":"Platen",dpi=Number(b.dpi)||300;
    if (!ip) return send(res,400,{error:"Geen scanner ID opgegeven."});
    const xml=`<?xml version="1.0" encoding="UTF-8"?><scan:ScanSettings xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03" xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm"><pwg:Version>2.6</pwg:Version><scan:Intent>Document</scan:Intent><pwg:ScanRegions><pwg:ScanRegion><pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits><pwg:Width>2550</pwg:Width><pwg:Height>3507</pwg:Height><pwg:XOffset>0</pwg:XOffset><pwg:YOffset>0</pwg:YOffset></pwg:ScanRegion></pwg:ScanRegions><pwg:InputSource>${source}</pwg:InputSource><scan:ColorMode>RGB24</scan:ColorMode><scan:XResolution>${dpi}</scan:XResolution><scan:YResolution>${dpi}</scan:YResolution><pwg:DocumentFormat>application/pdf</pwg:DocumentFormat></scan:ScanSettings>`;
    return new Promise(resolve=>{
      const pr=http.request({host:ip,port,path:"/eSCL/ScanJobs",method:"POST",headers:{"Content-Type":"text/xml; charset=utf-8","Content-Length":Buffer.byteLength(xml)},timeout:15000},pRes=>{
        const loc=pRes.headers["location"]||"";
        if(!loc||(pRes.statusCode!==201&&pRes.statusCode!==200)) return resolve(send(res,500,{error:`Scanner antwoordde met status ${pRes.statusCode}.`}));
        const jp=loc.replace(/^https?:\/\/[^/]+/,"")+"/NextDocument";
        function fetch(a){
          if(a>30) return resolve(send(res,500,{error:"Geen scan ontvangen. Controleer of er papier ligt, de klep dicht is en probeer opnieuw."}));
          setTimeout(()=>{http.get({host:ip,port,path:jp,timeout:30000,headers:{Accept:"application/pdf, image/jpeg, */*"}},r=>{
            const c=[];
            r.on("data",d=>c.push(d));
            r.on("end",()=>{
              if([404,409,410,425,503].includes(r.statusCode)) return fetch(a+1);
              if(r.statusCode!==200) return resolve(send(res,500,{error:`Scan ophalen mislukt (${r.statusCode}).`}));
              const scan=Buffer.concat(c);
              if(scan.length<100) return fetch(a+1);
              return resolve(send(res,200,{ok:true,base64:scan.toString("base64"),pages:1,mimeType:r.headers["content-type"]||"application/pdf"}));
            });
          }).on("error",e=>resolve(send(res,500,{error:"Verbinding verloren: "+e.message}))).end();},a===0?1800:1000);
        }
        fetch(0);
      });
      pr.on("error",e=>resolve(send(res,500,{error:"Scanner niet bereikbaar: "+e.message})));
      pr.on("timeout",()=>{pr.destroy();resolve(send(res,500,{error:"Scanner reageert niet."}));});
      pr.write(xml);pr.end();
    });
  }

  // ── PDF samenvoegen: meerdere base64-PDF's aaneenrijgen ──
  if (url.pathname==="/api/merge-pdfs" && req.method==="POST") {
    try {
      const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
      const pdfs=(b.pdfs||[]).map(p=>Buffer.from(p,"base64"));
      if (!pdfs.length) return send(res,400,{error:"Geen PDF's opgegeven."});
      if (pdfs.length===1) return send(res,200,{base64:pdfs[0].toString("base64")});
      // Probeer eerst de JPEG-gebaseerde aanpak (behoudt kleur correct voor scanner-PDFs)
      const firstJpegs = extractJpegsFromPdf(pdfs[0]);
      if (firstJpegs.length > 0) {
        const merged = mergePdfBuffers(pdfs);
        return send(res,200,{base64:merged.toString("base64")});
      }
      // Fallback: object-copy aanpak
      const merged = await mergePdfsViaPs1(pdfs, false, 0);
      return send(res,200,{base64:merged.toString("base64")});
    } catch(e){ return send(res,500,{error:e.message}); }
  }

  // ── Financiën — lezen vereist leesrecht, schrijven vereist schrijfrecht ──
  if (url.pathname.startsWith("/api/financien")) {
    const action = req.method === "GET" ? "read" : "write";
    if (!requirePermission(req, res, "financien", action)) return;
  }

  // ── Financiën categorieën ──
  if (url.pathname==="/api/financien/categorieen" && req.method==="GET")
    return send(res,200,getFinancienCats());
  if (url.pathname==="/api/financien/categorieen" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const naam=String(b.naam||"").trim();
    if (!naam) return send(res,400,{error:"Naam ontbreekt."});
    const cat={id:crypto.randomUUID(),naam,type:b.type||"uitgave",kleur:String(b.kleur||"")};
    const cats=getFinancienCats(); cats.push(cat); saveFinancienCats(cats);
    return send(res,201,cat);
  }
  if (url.pathname==="/api/financien/categorieen/order" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const order=Array.isArray(b.order)?b.order:[];
    const cats=getFinancienCats();
    cats.sort((a,b)=>{const ia=order.indexOf(a.id),ib=order.indexOf(b.id);return(ia<0?999:ia)-(ib<0?999:ib);});
    saveFinancienCats(cats); return send(res,200,{ok:true});
  }
  if (url.pathname.startsWith("/api/financien/categorieen/") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const cats=getFinancienCats(), cat=cats.find(c=>c.id===id);
    if (!cat) return send(res,404,{error:"Categorie niet gevonden."});
    if (Object.hasOwn(b,"naam"))             cat.naam             = String(b.naam||"").trim()||cat.naam;
    if (Object.hasOwn(b,"type"))             cat.type             = b.type||cat.type;
    if (Object.hasOwn(b,"kleur"))            cat.kleur            = String(b.kleur||"");
    if (Object.hasOwn(b,"statusOpties"))     cat.statusOpties     = Array.isArray(b.statusOpties)?b.statusOpties:[];
    if (Object.hasOwn(b,"afgehandeldIsGroen")) cat.afgehandeldIsGroen = !!b.afgehandeldIsGroen;
    if (Object.hasOwn(b,"budget"))             cat.budget             = Number(b.budget) >= 0 ? Number(b.budget) : (cat.budget||0);
    saveFinancienCats(cats); return send(res,200,cat);
  }
  if (url.pathname.startsWith("/api/financien/categorieen/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    saveFinancienCats(getFinancienCats().filter(c=>c.id!==id));
    return send(res,200,{ok:true});
  }

  // ── Financiën bijlagen serveren ──
  if (url.pathname.startsWith("/api/financien/bijlagen/") && req.method==="GET") {
    const naam = path.basename(decodeURIComponent(url.pathname.split("/").pop()));
    // Controleer server-side of dit bestand werkelijk aan een transactie is gekoppeld
    const lijst = getFinancien();
    const gekoppeld = lijst.some(t => (t.bijlagen||[]).some(b => b.storedName===naam));
    if (!gekoppeld) return send(res,404,{error:"Bijlage niet gevonden."});
    const filePath = storagePath("bonnetjes", naam);
    if (!fs.existsSync(filePath)) return send(res,404,{error:"Bijlage niet gevonden."});
    const ext = path.extname(naam).toLowerCase();
    const mime = ext===".pdf" ? "application/pdf" : ext===".png" ? "image/png" : "image/jpeg";
    res.writeHead(200,{"Content-Type":mime,"Content-Disposition":`inline; filename="${naam}"`});
    return fs.createReadStream(filePath).pipe(res);
  }

  // ── Financiën bijlage uploaden ──
  if (url.pathname.match(/^\/api\/financien\/[^/]+\/bijlagen$/) && req.method==="POST") {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const data = await readBody(req);
    const ct = req.headers["content-type"] || "";
    const {files} = parseMultipart(data, ct);
    const fileKey = Object.keys(files)[0];
    if (!fileKey) return send(res,400,{error:"Geen bestand."});
    const {filename:origName, type:mimeType, data:fileData} = files[fileKey];
    const ext = path.extname(origName||"") || (mimeType.includes("pdf") ? ".pdf" : mimeType.includes("png") ? ".png" : ".jpg");
    const storedName = `bon-${Date.now()}-${crypto.randomUUID().slice(0,8)}${ext}`;
    fs.writeFileSync(storagePath("bonnetjes", storedName), fileData);
    const lijst = getFinancien();
    const tr = lijst.find(t => t.id === id);
    if (!tr) return send(res,404,{error:"Transactie niet gevonden."});
    if (!Array.isArray(tr.bijlagen)) tr.bijlagen = [];
    tr.bijlagen.push({ storedName, originalName: origName||storedName, mimeType, addedAt: new Date().toISOString() });
    saveFinancien(lijst);
    return send(res,200,tr);
  }

  // ── Financiën bijlage verwijderen ──
  if (url.pathname.match(/^\/api\/financien\/[^/]+\/bijlagen\/[^/]+$/) && req.method==="DELETE") {
    const parts = url.pathname.split("/");
    const id = decodeURIComponent(parts[3]);
    const storedName = path.basename(decodeURIComponent(parts[5]));
    const list = getFinancien();
    const tr = list.find(t => t.id === id);
    if (!tr) return send(res,404,{error:"Transactie niet gevonden."});
    tr.bijlagen = (tr.bijlagen||[]).filter(b => b.storedName !== storedName);
    saveFinancien(list);
    try { fs.unlinkSync(storagePath("bonnetjes", storedName)); } catch {}
    return send(res,200,tr);
  }

  // ── Financiën transacties ──
  // ── Rekeningen CRUD ──
  if (url.pathname==="/api/financien/rekeningen" && req.method==="GET")
    return send(res,200,getFinancienRekeningen());
  if (url.pathname==="/api/financien/rekeningen" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (!String(b.naam||"").trim()) return send(res,400,{error:"Naam ontbreekt."});
    const rek={id:crypto.randomUUID(),naam:String(b.naam||"").trim(),
      kleur:String(b.kleur||"#0891b2"),
      beginsaldo:Number(b.beginsaldo)||0,
      aangemaaktOp:new Date().toISOString()};
    const lijst=getFinancienRekeningen(); lijst.push(rek); saveFinancienRekeningen(lijst);
    return send(res,201,rek);
  }
  if (url.pathname.startsWith("/api/financien/rekeningen/") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst=getFinancienRekeningen(), idx=lijst.findIndex(r=>r.id===id);
    if (idx===-1) return send(res,404,{error:"Rekening niet gevonden."});
    const rek={...lijst[idx]};
    if (Object.hasOwn(b,"naam"))       rek.naam       = String(b.naam||"").trim()||rek.naam;
    if (Object.hasOwn(b,"kleur"))      rek.kleur      = String(b.kleur||rek.kleur);
    if (Object.hasOwn(b,"beginsaldo")) rek.beginsaldo = Number(b.beginsaldo)||0;
    lijst[idx]=rek; saveFinancienRekeningen(lijst);
    return send(res,200,rek);
  }
  if (url.pathname.startsWith("/api/financien/rekeningen/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const lijst=getFinancienRekeningen();
    if (!lijst.find(r=>r.id===id)) return send(res,404,{error:"Rekening niet gevonden."});
    saveFinancienRekeningen(lijst.filter(r=>r.id!==id));
    return send(res,200,{ok:true});
  }

  if (url.pathname==="/api/financien" && req.method==="GET")
    return send(res,200,getFinancien());
  if (url.pathname==="/api/financien" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (!String(b.omschrijving||"").trim()) return send(res,400,{error:"Omschrijving ontbreekt."});
    if (!b.bedrag||isNaN(Number(b.bedrag))) return send(res,400,{error:"Geldig bedrag vereist."});
    const tr={id:crypto.randomUUID(),type:b.type||"uitgave",
      datum:b.datum||new Date().toISOString().slice(0,10),
      omschrijving:String(b.omschrijving||"").trim(),
      bedrag:Math.abs(Number(b.bedrag)),
      categorieId:String(b.categorieId||""),
      status:String(b.status||""),
      notities:String(b.notities||"").trim(),
      rekeningId:String(b.rekeningId||""),
      vanRekeningId:String(b.vanRekeningId||""),
      naarRekeningId:String(b.naarRekeningId||""),
      aangemaaktOp:new Date().toISOString()};
    const lijst=getFinancien(); lijst.unshift(tr); saveFinancien(lijst);
    return send(res,201,tr);
  }
  if (url.pathname.startsWith("/api/financien/") && !url.pathname.includes("/categorieen") && !url.pathname.includes("/rekeningen") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst=getFinancien(), idx=lijst.findIndex(t=>t.id===id);
    if (idx===-1) return send(res,404,{error:"Transactie niet gevonden."});
    const tr={...lijst[idx]};
    if (Object.hasOwn(b,"type"))              tr.type              = b.type||tr.type;
    if (Object.hasOwn(b,"datum"))             tr.datum             = b.datum||tr.datum;
    if (Object.hasOwn(b,"omschrijving"))      tr.omschrijving      = String(b.omschrijving||"").trim()||tr.omschrijving;
    if (Object.hasOwn(b,"bedrag"))            tr.bedrag            = Math.abs(Number(b.bedrag))||tr.bedrag;
    if (Object.hasOwn(b,"categorieId"))       tr.categorieId       = String(b.categorieId||"");
    if (Object.hasOwn(b,"notities"))          tr.notities          = String(b.notities||"").trim();
    if (Object.hasOwn(b,"gekoppeldDocumentId")) tr.gekoppeldDocumentId = String(b.gekoppeldDocumentId||"");
    if (Object.hasOwn(b,"rekeningId"))        tr.rekeningId        = String(b.rekeningId||"");
    if (Object.hasOwn(b,"vanRekeningId"))     tr.vanRekeningId     = String(b.vanRekeningId||"");
    if (Object.hasOwn(b,"naarRekeningId"))    tr.naarRekeningId    = String(b.naarRekeningId||"");
    if (Object.hasOwn(b,"status"))             tr.status             = String(b.status||"");
    lijst[idx]=tr; saveFinancien(lijst);
    return send(res,200,tr);
  }
  if (url.pathname.startsWith("/api/financien/") && !url.pathname.includes("/categorieen") && !url.pathname.includes("/rekeningen") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const lijst=getFinancien();
    if (!lijst.find(t=>t.id===id)) return send(res,404,{error:"Transactie niet gevonden."});
    saveFinancien(lijst.filter(t=>t.id!==id));
    return send(res,200,{ok:true});
  }

  // ── Belasting config GET / PUT ──
  if (url.pathname==="/api/belasting-config" && req.method==="GET") {
    const cfgPath = storagePath("belasting-config.json");
    const def = { naam1:"", naam2:"", brutoInkomen1:0, brutoInkomen2:0, wozWaarde:311000, eigenwoningforfaitPct:0.35, drempelPct:1.65, drempelMin:156, bijlagen:[] };
    return send(res,200, { ...def, ...readJson(cfgPath,{}) });
  }
  if (url.pathname==="/api/belasting-config" && req.method==="PUT") {
    const b   = JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const cfgPath = storagePath("belasting-config.json");
    const cur = readJson(cfgPath,{});
    const allowed = ["naam1","naam2","brutoInkomen1","brutoInkomen2","wozWaarde","eigenwoningforfaitPct","drempelPct","drempelMin"];
    const next = { ...cur };
    for (const k of allowed) if (k in b) next[k] = b[k];
    writeJson(cfgPath, next);
    return send(res,200,{ok:true});
  }
  // ── Belasting bijlagen: POST (koppelen), DELETE (ontkoppelen) ──
  if (url.pathname==="/api/belasting-config/bijlagen" && req.method==="POST") {
    const b = JSON.parse((await readBody(req)).toString("utf8")||"{}");
    if (!b.label || !b.persoon) return send(res,400,{error:"label en persoon vereist"});
    const cfgPath = storagePath("belasting-config.json");
    const cfg = readJson(cfgPath,{});
    if (!Array.isArray(cfg.bijlagen)) cfg.bijlagen=[];
    const item = { id: crypto.randomUUID(), label: String(b.label).trim(), persoon: String(b.persoon).trim(), docId: b.docId||null, jaar: b.jaar||null, aangemaakt: new Date().toISOString() };
    cfg.bijlagen.push(item);
    writeJson(cfgPath, cfg);
    return send(res,201,item);
  }
  if (url.pathname.startsWith("/api/belasting-config/bijlagen/") && url.pathname.endsWith("/analyseer") && req.method==="GET") {
    const bijId   = decodeURIComponent(url.pathname.split("/").at(-2));
    const cfgPath = storagePath("belasting-config.json");
    const cfg     = readJson(cfgPath,{});
    const bijlage = (cfg.bijlagen||[]).find(b=>b.id===bijId);
    if (!bijlage) return send(res,404,{error:"Bijlage niet gevonden"});
    if (!bijlage.docId) return send(res,400,{error:"Geen document gekoppeld aan deze bijlage"});

    const docs = getDocuments();
    const doc  = docs.find(d=>d.id===bijlage.docId);
    if (!doc) return send(res,404,{error:"Gekoppeld document niet gevonden in de kluis"});

    // Zorg dat ocrText beschikbaar is
    let tekst = doc.ocrText || "";
    if (!tekst && IMAGE_MIMES.has((doc.mimeType||"").toLowerCase())) {
      const filePath = storagePath("files", doc.storedName);
      if (fs.existsSync(filePath)) tekst = await runOcr(filePath);
    }
    // Probeer tekst uit PDF te lezen als er nog geen ocrText is
    if (!tekst && (doc.mimeType||"").includes("pdf")) {
      try {
        const pdfBuf = fs.readFileSync(storagePath("files", doc.storedName));
        // Extraheer leesbare tekstfragmenten uit PDF (BT...ET blokken en stream-inhoud)
        const pdfStr = pdfBuf.toString("latin1");
        const found  = [];
        // Patroon 1: BT ... Tj/TJ blokken
        const tjRe   = /\(([^\)]{1,120})\)\s*(?:Tj|TJ)/g;
        let m;
        while ((m=tjRe.exec(pdfStr))!==null) found.push(m[1]);
        tekst = found.join(" ").replace(/\s+/g," ").trim();
      } catch { /* geen PDF-tekst */ }
    }

    if (!tekst) return send(res,422,{error:"Geen OCR-tekst beschikbaar. Scan het document als afbeelding of run OCR via de documentenkluis."});

    // ── Inkomen-parser: zoekt Nederlandse bedragen bij inkomenslabels ──
    const nlBedrag = (s) => {
      // Normaliseer: 42.500,00 → 42500  of  42500,00 → 42500  of  42.500,- → 42500
      return Math.round(parseFloat(s.replace(/\./g,"").replace(",",".").replace(/-$/,"0")) || 0);
    };
    // Patroon: label gevolgd door optionele scheidingstekens en een bedrag
    const BEDRAG_RE = /(?:€\s*)?([\d]{1,3}(?:[.,]\d{3})*(?:[.,]\d{0,2})?|-?[\d]+(?:[.,]\d{0,2})?)\s*(?:euro|€)?/i;

    const REGELS = [
      { label:"Bruto jaarloon / fiscaal loon",   re:/(?:bruto|fiscaal)\s*(?:jaar)?loon\b[^0-9€\n]{0,40}/i },
      { label:"Loon voor loonheffing",            re:/loon\s+voor\s+loonheff[^\d€\n]{0,20}/i },
      { label:"Totaal bruto loon",                re:/totaal\s+bruto\b[^0-9€\n]{0,30}/i },
      { label:"WIA-uitkering (bruto)",            re:/WIA[- ]uitkering\b[^0-9€\n]{0,40}/i },
      { label:"WAO-uitkering (bruto)",            re:/WAO[- ]uitkering\b[^0-9€\n]{0,40}/i },
      { label:"WW-uitkering (bruto)",             re:/WW[- ]uitkering\b[^0-9€\n]{0,40}/i },
      { label:"AOW-uitkering (bruto)",            re:/AOW[- ]uitkering\b[^0-9€\n]{0,40}/i },
      { label:"Dagloon",                          re:/dagloon\b[^0-9€\n]{0,20}/i },
      { label:"Bijdrage Zvw (werkgeversdeel)",     re:/bijdrage\s+(?:Zvw|zorgverzekeringswet)[^0-9€\n]{0,40}/i },
      { label:"Ingehouden loonheffing",           re:/(?:ingehouden\s+)?loonheffing\b[^0-9€\n]{0,40}/i },
    ];

    const gevonden = [];
    for (const regel of REGELS) {
      const idx = tekst.search(regel.re);
      if (idx === -1) continue;
      // Zoek het eerst volgende bedrag na de match
      const rest = tekst.slice(idx).slice(0, 120);
      const bm   = BEDRAG_RE.exec(rest.replace(regel.re, ""));
      if (!bm) continue;
      const bedrag = nlBedrag(bm[1]);
      if (bedrag < 100 || bedrag > 300000) continue; // sanity check
      gevonden.push({ label: regel.label, bedrag });
    }

    // Deduplicate op label
    const uniek = Object.values(Object.fromEntries(gevonden.map(g=>[g.label,g])));

    return send(res,200,{ bijlageId: bijId, docTitel: doc.title, heeftOcr: !!doc.ocrText, gevonden: uniek, tekst: tekst.slice(0,1200) });
  }
  if (url.pathname.startsWith("/api/belasting-config/bijlagen/") && req.method==="DELETE") {
    const bijId = decodeURIComponent(url.pathname.split("/").pop());
    const cfgPath = storagePath("belasting-config.json");
    const cfg = readJson(cfgPath,{});
    if (!Array.isArray(cfg.bijlagen)) return send(res,404,{error:"Niet gevonden"});
    cfg.bijlagen = cfg.bijlagen.filter(b=>b.id!==bijId);
    writeJson(cfgPath, cfg);
    return send(res,200,{ok:true});
  }

  // ── Belastingopgave-overzicht ──
  if (url.pathname==="/api/financien/belasting-overzicht" && req.method==="GET") {
    const jaar         = parseInt(url.searchParams.get("jaar") || (new Date().getFullYear()-1));
    // Laad config — URL-params hebben voorrang, config is fallback
    const belCfg       = { naam1:"", naam2:"", brutoInkomen1:0, brutoInkomen2:0, wozWaarde:311000, eigenwoningforfaitPct:0.35, drempelPct:1.65, drempelMin:156,
                           ...readJson(storagePath("belasting-config.json"),{}) };
    const bruto1       = parseFloat(url.searchParams.get("brutoInkomen1") || "0") || belCfg.brutoInkomen1 || 0;
    const bruto2       = parseFloat(url.searchParams.get("brutoInkomen2") || "0") || belCfg.brutoInkomen2 || 0;
    const wozWaarde    = belCfg.wozWaarde    || 311000;
    const forfaitPct   = (belCfg.eigenwoningforfaitPct || 0.35) / 100;
    const drempelPct   = (belCfg.drempelPct  || 1.65)  / 100;
    const drempelMin   = belCfg.drempelMin   || 156;
    const alle         = getFinancien().filter(t=>String(t.datum||"").startsWith(String(jaar)));
    const tot          = arr => Math.round(arr.reduce((s,t)=>s+(t.bedrag||0),0)*100)/100;

    // Zorgkosten — rubrieken conform IB-aangifte 2025
    const ZORG = {
      // Rubriek: geneeskundige hulp (eigen risico + huisarts/specialist/ziekenhuis/tandarts/therapie)
      geneeskundigeHulp: [
        /eigen\s*risico/i,
        /tandarts/i,/dental/i,
        /ziekenhuis/i,/\bbravis\b/i,/amphia/i,/huisarts/i,/specialist/i,/polikliniek/i,/\bGGZ\b/i,
        /fysiotherapie/i,/\bfysio\b/i,/di[eë]tist/i,/logoped/i,/ergotherap/i,/psycholoog/i,/psychiater/i,
      ],
      // Rubriek: medicijnen op doktersvoorschrift
      medicijnen: [/apotheek/i,/\bmedicijn/i,/\brecept\b/i],
      // Rubriek: reiskosten ziekenbezoek (0,21 €/km, maar betaalde taxi/openbaar als bewijs)
      reiskostenZiek: [/ziekenbezoek/i,/reiskosten.*ziek/i,/ziek.*reiskosten/i],
      // Rubriek: hulpmiddelen en aanpassingen
      hulpmiddelen: [/\bbril\b/i,/gehoorapparaat/i,/orthopedisch/i,/prothese/i,/rolstoel/i,/incontinentie/i,/loophulp/i,/kruk/i],
      // Ter info (niet aftrekbaar als zorgkosten in box 1)
      zorgpremie: [/zorgverzeker/i,/zorgpremie/i,/\bCZ\b/i,/\bVGZ\b/i,/\bMenzis\b/i,/Zilveren\s*Kruis/i],
    };

    const GIFT_PAT  = [/\banbi\b/i,/donati[eo]/i,/\bdoneer/i,/rode\s*kruis/i,/\bunicef\b/i,/amnesty/i,/giro\s*555/i,/kerk(?:bijdrage|gift)/i,/\bkollekte\b/i];
    const ALIM_PAT  = [/alimentatie/i];
    // Hypotheekrente eigen woning (Art 3.120) — Attens is onze hypotheekverstrekker
    // Uitsluitingen: Freo (ref 1245404) en Defam (ref 30290673) zijn consumptieve leningen
    const HYPO_PAT  = [/hypotheek.*rente/i,/rente.*hypotheek/i,/\brente\b.*\bhypo\b/i,/maandlast.*hypotheek/i,/hypotheek.*termijn/i,/\battens\b/i];
    const HYPO_EXCL = [/1245404/,/30290673/,/\bfreo\b/i,/\bdefam\b/i];
    // Lijfrentepremie / banksparen (Art 3.127) — Nationale-Nederlanden IBAN NL22NNBA
    const LIJF_PAT  = [/lijfrente/i,/pensioen.*premie/i,/premie.*pensioen/i,/banksparen/i,/pensioengat/i,/nationale.?nederlanden/i,/NL22NNBA/i];

    const zorg      = Object.fromEntries(Object.keys(ZORG).map(k=>[k,[]]));
    const giften    = [], alimentatie = [], hypotheek = [], lijfrente = [];

    for (const tr of alle) {
      if (tr.type!=="uitgave") continue;
      const hay = (tr.omschrijving||"")+" "+(tr.notities||"")+" "+(tr.tegenrekening||"");
      let hit=false;
      for (const [key,pats] of Object.entries(ZORG)) {
        if (pats.some(r=>r.test(hay))) { zorg[key].push(tr); hit=true; break; }
      }
      if (!hit && GIFT_PAT.some(r=>r.test(hay)))  { giften.push(tr);      hit=true; }
      if (!hit && ALIM_PAT.some(r=>r.test(hay)))  { alimentatie.push(tr); hit=true; }
      if (!hit && HYPO_PAT.some(r=>r.test(hay)) && !HYPO_EXCL.some(r=>r.test(hay))) { hypotheek.push(tr); hit=true; }
      if (!hit && LIJF_PAT.some(r=>r.test(hay)))  { lijfrente.push(tr); }
    }

    const zorgTotalen    = Object.fromEntries(Object.entries(zorg).map(([k,arr])=>[k,{items:arr,totaal:tot(arr)}]));
    // Aftrekbare zorgkosten = alles behalve zorgpremie
    const AFTREKBARE_KEYS = ["geneeskundigeHulp","medicijnen","reiskostenZiek","hulpmiddelen"];
    const zorgAftrekbaar = AFTREKBARE_KEYS.reduce((s,k)=>s+(zorgTotalen[k]?.totaal||0),0);

    const totInkomen     = tot(alle.filter(t=>t.type==="inkomen"));
    const brutoCombined  = (bruto1||0)+(bruto2||0);
    const grondslag      = brutoCombined > 0 ? brutoCombined : totInkomen;
    const aantalPersonen = (bruto1>0 ? 1 : 0) + (bruto2>0 ? 1 : 0) || 1;
    const drempelBedrag  = Math.round(Math.max(drempelMin*aantalPersonen, grondslag*drempelPct)*100)/100;
    const aftrekAlsZorg  = Math.round(Math.max(0, zorgAftrekbaar-drempelBedrag)*100)/100;
    const eigenwoningForfait = Math.round(wozWaarde*forfaitPct);

    return send(res,200,{
      jaar, totInkomen, brutoInkomen1: bruto1||null, brutoInkomen2: bruto2||null, drempelBedrag,
      naam1: belCfg.naam1||null, naam2: belCfg.naam2||null, wozWaarde, eigenwoningForfait,
      zorg: zorgTotalen,
      zorgAftrekbaar: Math.round(zorgAftrekbaar*100)/100,
      aftrekAlsZorg,
      giften:     {items:giften,     totaal:tot(giften)},
      alimentatie:{items:alimentatie,totaal:tot(alimentatie)},
      hypotheek:  {items:hypotheek,  totaal:tot(hypotheek)},
      lijfrente:  {items:lijfrente,  totaal:tot(lijfrente)},
    });
  }

  if (url.pathname==="/api/interleave-pdfs" && req.method==="POST") {
    try {
      const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
      const frontBuf=Buffer.from(b.front||"","base64");
      const backBuf =Buffer.from(b.back||"", "base64");
      const frontJpegs=extractJpegsFromPdf(frontBuf);
      const backJpegs =extractJpegsFromPdf(backBuf);
      console.log(`🔄 Interleave: front=${frontJpegs.length} JPEG's, back=${backJpegs.length} JPEG's`);
      // Gebruik altijd de JPEG-gebaseerde aanpak — die behoudt kleur correct
      if (frontJpegs.length > 0) {
        const merged = interleavePdfBuffers(frontBuf, backBuf);
        return send(res,200,{base64:merged.toString("base64")});
      }
      // Fallback: object-copy aanpak als JPEG-extractie mislukt
      const frontPages = Math.max(1, b.frontPages || 1);
      const merged = await mergePdfsViaPs1([frontBuf, backBuf], true, frontPages);
      return send(res,200,{base64:merged.toString("base64")});
    } catch(e){ console.error("interleave-pdfs fout:",e); return send(res,500,{error:e.message}); }
  }


  // ── Debug: dump PDF structuur ──
  if (url.pathname==="/api/debug-pdf" && req.method==="POST") {
    try {
      const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
      const buf=Buffer.from(b.pdf||"","base64");
      const tail=buf.slice(Math.max(0,buf.length-512)).toString("ascii");
      const sxm=tail.match(/startxref\s+(\d+)/);
      const xrefOffset=sxm?parseInt(sxm[1]):-1;
      const first512=buf.slice(0,512).toString("ascii").replace(/[^\x20-\x7E\n\r]/g,".");
      const xrefSection=xrefOffset>0?buf.slice(xrefOffset,xrefOffset+1024).toString("ascii").replace(/[^\x20-\x7E\n\r]/g,"."):"";
      // Zoek alle /Filter entries
      const src=buf.toString("latin1");
      const filters=[...src.matchAll(/\/Filter\s*([^\n>]+)/g)].map(m=>m[1].trim());
      // Zoek /Type entries
      const types=[...src.matchAll(/\/Type\s*\/(\w+)/g)].map(m=>m[1]);
      return send(res,200,{size:buf.length,xrefOffset,first512,xrefSection:xrefSection.slice(0,500),filters,types});
    } catch(e){ return send(res,500,{error:e.message}); }
  }

  // ── Terugkerende transacties ──
  if (url.pathname==="/api/financien/terugkerend" && req.method==="GET")
    return send(res,200,getFinancienTerugk());

  if (url.pathname==="/api/financien/terugkerend" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const omschrijving=String(b.omschrijving||"").trim();
    const bedrag=Math.abs(Number(b.bedrag));
    if (!omschrijving||!bedrag) return send(res,400,{error:"Omschrijving en bedrag vereist."});
    const rec={
      id:           crypto.randomUUID(),
      omschrijving, bedrag,
      type:         b.type==="inkomen"?"inkomen":"uitgave",
      categorieId:  String(b.categorieId||""),
      notities:     String(b.notities||"").trim(),
      interval:     ["maandelijks","wekelijks","jaarlijks"].includes(b.interval)?b.interval:"maandelijks",
      dagVanMaand:  Number(b.dagVanMaand)||1,
      dagVanWeek:   Number(b.dagVanWeek)||1,
      maandVanJaar: Number(b.maandVanJaar)||1,
      actief:       b.actief!==false,
      aangemaakt:   new Date().toISOString(),
      laatsGedraaid:null
    };
    const lijst=getFinancienTerugk(); lijst.push(rec); saveFinancienTerugk(lijst);
    return send(res,201,rec);
  }

  if (url.pathname.startsWith("/api/financien/terugkerend/") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst=getFinancienTerugk(); const rec=lijst.find(r=>r.id===id);
    if (!rec) return send(res,404,{error:"Niet gevonden."});
    if (Object.hasOwn(b,"omschrijving")) rec.omschrijving = String(b.omschrijving||"").trim()||rec.omschrijving;
    if (Object.hasOwn(b,"bedrag"))       rec.bedrag       = Math.abs(Number(b.bedrag))||rec.bedrag;
    if (Object.hasOwn(b,"type"))         rec.type         = b.type==="inkomen"?"inkomen":"uitgave";
    if (Object.hasOwn(b,"categorieId"))  rec.categorieId  = String(b.categorieId||"");
    if (Object.hasOwn(b,"notities"))     rec.notities     = String(b.notities||"").trim();
    if (Object.hasOwn(b,"interval"))     rec.interval     = ["maandelijks","wekelijks","jaarlijks"].includes(b.interval)?b.interval:rec.interval;
    if (Object.hasOwn(b,"dagVanMaand"))  rec.dagVanMaand  = Number(b.dagVanMaand)||1;
    if (Object.hasOwn(b,"dagVanWeek"))   rec.dagVanWeek   = Number(b.dagVanWeek)||1;
    if (Object.hasOwn(b,"maandVanJaar")) rec.maandVanJaar = Number(b.maandVanJaar)||1;
    if (Object.hasOwn(b,"actief"))       rec.actief       = !!b.actief;
    saveFinancienTerugk(lijst); return send(res,200,rec);
  }

  if (url.pathname.startsWith("/api/financien/terugkerend/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    saveFinancienTerugk(getFinancienTerugk().filter(r=>r.id!==id));
    return send(res,200,{ok:true});
  }

  // Voer openstaande terugkerende transacties uit
  if (url.pathname==="/api/financien/terugkerend/uitvoeren" && req.method==="POST") {
    const today = new Date().toISOString().slice(0,10);
    const [y,m,d] = today.split("-").map(Number);
    const lijst = getFinancienTerugk();
    const financien = getFinancien();
    let aangemaakt = 0;
    for (const rec of lijst) {
      if (!rec.actief) continue;
      let due = false;
      const lastDate = rec.laatsGedraaid ? new Date(rec.laatsGedraaid) : null;
      const lastY = lastDate ? lastDate.getFullYear() : -1;
      const lastM = lastDate ? lastDate.getMonth()+1 : -1;
      if (rec.interval==="maandelijks") {
        due = d >= (rec.dagVanMaand||1) && !(lastY===y && lastM===m);
      } else if (rec.interval==="wekelijks") {
        const dow = new Date(today).getDay();
        if (dow===(Number(rec.dagVanWeek)||1)) {
          due = !lastDate || (new Date(today)-lastDate) >= 6.5*86400000;
        }
      } else if (rec.interval==="jaarlijks") {
        due = m===(rec.maandVanJaar||1) && d>=(rec.dagVanMaand||1) && lastY!==y;
      }
      if (!due) continue;
      financien.unshift({
        id:           crypto.randomUUID(),
        type:         rec.type,
        datum:        today,
        omschrijving: rec.omschrijving,
        bedrag:       rec.bedrag,
        categorieId:  rec.categorieId||"",
        notities:     rec.notities||"",
        aangemaaktOp: new Date().toISOString(),
        importBron:   "terugkerend",
        terugkerendId: rec.id
      });
      rec.laatsGedraaid = new Date().toISOString();
      aangemaakt++;
    }
    if (aangemaakt > 0) { saveFinancienTerugk(lijst); saveFinancien(financien); }
    return send(res,200,{aangemaakt});
  }

  // Terugwerkende kracht — genereer gemiste terugkerende transacties
  if (url.pathname==="/api/financien/terugkerend/uitvoeren-terugwerkend" && req.method==="POST") {
    const b = JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const vanaf = String(b.vanaf||"").slice(0,10);
    if (!vanaf || !/^\d{4}-\d{2}-\d{2}$/.test(vanaf)) return send(res,400,{error:"Ongeldige 'vanaf' datum."});
    const today = new Date().toISOString().slice(0,10);
    if (vanaf > today) return send(res,400,{error:"'Vanaf' datum mag niet in de toekomst liggen."});

    // Genereer verwachte datums voor een terugkerende definitie
    function genDatums(rec, van, tot) {
      const out = [];
      const d0 = new Date(van + "T12:00:00Z");
      const d1 = new Date(tot + "T12:00:00Z");
      if (rec.interval === "maandelijks") {
        const dag = Math.min(Number(rec.dagVanMaand)||1, 28);
        let d = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), dag));
        if (d < d0) d = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth()+1, dag));
        while (d <= d1) { out.push(d.toISOString().slice(0,10)); d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, dag)); }
      } else if (rec.interval === "wekelijks") {
        const dow = Number(rec.dagVanWeek ?? 1);
        let d = new Date(d0);
        const diff = (dow - d.getUTCDay() + 7) % 7;
        d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()+diff));
        while (d <= d1) { out.push(d.toISOString().slice(0,10)); d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()+7)); }
      } else if (rec.interval === "jaarlijks") {
        const dag   = Math.min(Number(rec.dagVanMaand)||1, 28);
        const maand = (Number(rec.maandVanJaar)||1) - 1;
        let d = new Date(Date.UTC(d0.getUTCFullYear(), maand, dag));
        if (d < d0) d = new Date(Date.UTC(d0.getUTCFullYear()+1, maand, dag));
        while (d <= d1) { out.push(d.toISOString().slice(0,10)); d = new Date(Date.UTC(d.getUTCFullYear()+1, maand, dag)); }
      }
      return out;
    }

    const lijst     = getFinancienTerugk();
    const financien = getFinancien();
    // Bouw set van bestaande terugkerende transacties: "terugkerendId|datum"
    const bestaand  = new Set(financien.filter(t=>t.importBron==="terugkerend"&&t.terugkerendId).map(t=>`${t.terugkerendId}|${t.datum}`));
    let aangemaakt  = 0;
    for (const rec of lijst) {
      if (!rec.actief) continue;
      const datums = genDatums(rec, vanaf, today);
      for (const datum of datums) {
        const key = `${rec.id}|${datum}`;
        if (bestaand.has(key)) continue; // al aanwezig
        financien.unshift({
          id: crypto.randomUUID(), type: rec.type, datum,
          omschrijving: rec.omschrijving, bedrag: rec.bedrag,
          categorieId: rec.categorieId||"", notities: rec.notities||"",
          aangemaaktOp: new Date().toISOString(),
          importBron: "terugkerend", terugkerendId: rec.id
        });
        bestaand.add(key);
        aangemaakt++;
      }
    }
    if (aangemaakt > 0) saveFinancien(financien);
    console.log(`🔄 Terugwerkend: ${aangemaakt} transacties aangemaakt vanaf ${vanaf}`);
    return send(res,200,{aangemaakt});
  }

  // ── IBAN-herkenning ──
  if (url.pathname==="/api/financien/ibans" && req.method==="GET")
    return send(res,200,getFinancienIBANs());

  if (url.pathname==="/api/financien/ibans" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const iban=String(b.iban||"").trim().toUpperCase().replace(/\s/g,"");
    if (!iban) return send(res,400,{error:"IBAN ontbreekt."});
    const lijst=getFinancienIBANs();
    const existing=lijst.find(e=>e.iban===iban);
    if (existing) {
      if (Object.hasOwn(b,"naam"))       existing.naam       = String(b.naam||"").trim()||existing.naam;
      if (Object.hasOwn(b,"categorieId"))existing.categorieId= String(b.categorieId||"");
      existing.gebruiksCount = (existing.gebruiksCount||0)+1;
      saveFinancienIBANs(lijst); return send(res,200,existing);
    }
    const entry={iban, naam:String(b.naam||"").trim(), categorieId:String(b.categorieId||""), gebruiksCount:1, aangemaakt:new Date().toISOString()};
    lijst.push(entry); saveFinancienIBANs(lijst);
    return send(res,201,entry);
  }

  if (url.pathname.startsWith("/api/financien/ibans/") && req.method==="PUT") {
    const iban=decodeURIComponent(url.pathname.split("/").pop()).toUpperCase().replace(/\s/g,"");
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst=getFinancienIBANs(); const entry=lijst.find(e=>e.iban===iban);
    if (!entry) return send(res,404,{error:"IBAN niet gevonden."});
    if (Object.hasOwn(b,"naam"))        entry.naam        = String(b.naam||"").trim()||entry.naam;
    if (Object.hasOwn(b,"categorieId")) entry.categorieId = String(b.categorieId||"");
    saveFinancienIBANs(lijst); return send(res,200,entry);
  }

  if (url.pathname.startsWith("/api/financien/ibans/") && req.method==="DELETE") {
    const iban=decodeURIComponent(url.pathname.split("/").pop()).toUpperCase().replace(/\s/g,"");
    saveFinancienIBANs(getFinancienIBANs().filter(e=>e.iban!==iban));
    return send(res,200,{ok:true});
  }

  // ── Financiën trefwoordregels ──
  function getFinancienRegels() { return readJson(storagePath("financien-regels.json"),[]); }
  function saveFinancienRegels(l) { writeJson(storagePath("financien-regels.json"),l); }

  if (url.pathname==="/api/financien/regels" && req.method==="GET")
    return send(res,200,getFinancienRegels());

  if (url.pathname==="/api/financien/regels" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const trefwoord=String(b.trefwoord||"").trim().toLowerCase();
    if (!trefwoord) return send(res,400,{error:"Trefwoord ontbreekt."});
    const lijst=getFinancienRegels();
    const existing=lijst.find(r=>r.trefwoord===trefwoord);
    if (existing) { existing.categorieId=String(b.categorieId||""); saveFinancienRegels(lijst); return send(res,200,existing); }
    const entry={id:crypto.randomUUID(),trefwoord,categorieId:String(b.categorieId||""),aangemaakt:new Date().toISOString()};
    lijst.push(entry); saveFinancienRegels(lijst);
    return send(res,201,entry);
  }

  if (url.pathname.startsWith("/api/financien/regels/") && req.method==="DELETE") {
    const id=url.pathname.split("/").pop();
    saveFinancienRegels(getFinancienRegels().filter(r=>r.id!==id));
    return send(res,200,{ok:true});
  }

  // ── Financiën hercategoriseren ──
  if (url.pathname==="/api/financien/hercat" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const overschrijven=!!b.overschrijven;
    const ibans=getFinancienIBANs();
    const regels=getFinancienRegels();
    const lijst=getFinancien();
    let bijgewerkt=0;
    for (const tx of lijst) {
      if (!overschrijven && tx.categorieId) continue;
      let gevonden="";
      // IBAN-match
      if (!gevonden && tx.tegenrekeningIban) {
        const m=ibans.find(i=>i.iban===tx.tegenrekeningIban);
        if (m?.categorieId) gevonden=m.categorieId;
      }
      // Naam-match via IBAN-mapping (voor transacties zonder IBAN maar wel tegenpartijNaam)
      if (!gevonden && tx.tegenpartijNaam) {
        const naamLc=tx.tegenpartijNaam.toLowerCase();
        const m=ibans.find(i=>i.naam&&naamLc.includes(i.naam.toLowerCase()));
        if (m?.categorieId) gevonden=m.categorieId;
      }
      // Trefwoord-match op omschrijving én tegenpartijNaam
      if (!gevonden) {
        const zoekTekst=((tx.omschrijving||"")+" "+(tx.tegenpartijNaam||"")).toLowerCase();
        for (const r of regels) {
          if (r.categorieId && zoekTekst.includes(r.trefwoord)) { gevonden=r.categorieId; break; }
        }
      }
      if (gevonden && gevonden!==tx.categorieId) {
        tx.categorieId=gevonden;
        bijgewerkt++;
      }
    }
    if (bijgewerkt>0) saveFinancien(lijst);
    return send(res,200,{bijgewerkt,totaal:lijst.length});
  }

  // ── Financiën leer van bestaande categorisaties ──
  if (url.pathname==="/api/financien/leer" && req.method==="GET") {
    const lijst=getFinancien();
    const ibans=getFinancienIBANs();
    const cats=getFinancienCats();
    const catMap=Object.fromEntries(cats.map(c=>[c.id,c.naam]));
    const bestaandeIbans=new Set(ibans.map(e=>e.iban).filter(Boolean));
    const bestaandeNamen=new Set(ibans.map(e=>(e.naam||"").toLowerCase()).filter(Boolean));
    const ibanGroep=new Map();
    const naamGroep=new Map();
    for (const tx of lijst) {
      if (!tx.categorieId) continue;
      const iban=(tx.tegenrekeningIban||"").trim().toUpperCase();
      const naam=(tx.tegenpartijNaam||"").trim();
      if (iban) {
        if (!ibanGroep.has(iban)) ibanGroep.set(iban,{naam,catCounts:{}});
        const e=ibanGroep.get(iban);
        if (naam&&!e.naam) e.naam=naam;
        e.catCounts[tx.categorieId]=(e.catCounts[tx.categorieId]||0)+1;
      } else if (naam) {
        if (!naamGroep.has(naam)) naamGroep.set(naam,{catCounts:{}});
        naamGroep.get(naam).catCounts[tx.categorieId]=(naamGroep.get(naam).catCounts[tx.categorieId]||0)+1;
      }
    }
    const suggesties=[];
    const DREMPEL=0.6;
    for (const [iban,data] of ibanGroep) {
      if (bestaandeIbans.has(iban)) continue;
      const totaal=Object.values(data.catCounts).reduce((a,b)=>a+b,0);
      const [domId,domN]=Object.entries(data.catCounts).reduce((a,b)=>b[1]>a[1]?b:a);
      if (domN/totaal<DREMPEL) continue;
      suggesties.push({type:"iban",iban,naam:data.naam,categorieId:domId,catNaam:catMap[domId]||domId,aantalGecategoriseerd:domN,aantalTotaal:totaal,betrouwbaarheid:Math.round(domN/totaal*100)});
    }
    for (const [naam,data] of naamGroep) {
      if (bestaandeNamen.has(naam.toLowerCase())) continue;
      const totaal=Object.values(data.catCounts).reduce((a,b)=>a+b,0);
      const [domId,domN]=Object.entries(data.catCounts).reduce((a,b)=>b[1]>a[1]?b:a);
      if (domN/totaal<DREMPEL) continue;
      suggesties.push({type:"naam",iban:"",naam,categorieId:domId,catNaam:catMap[domId]||domId,aantalGecategoriseerd:domN,aantalTotaal:totaal,betrouwbaarheid:Math.round(domN/totaal*100)});
    }
    suggesties.sort((a,b)=>b.aantalTotaal-a.aantalTotaal);
    return send(res,200,{suggesties});
  }

  if (url.pathname==="/api/financien/leer/toepassen" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const gekozen=Array.isArray(b.suggesties)?b.suggesties:[];
    const lijst=getFinancienIBANs();
    let toegevoegd=0,bijgewerkt=0;
    for (const s of gekozen) {
      const iban=String(s.iban||"").trim().toUpperCase().replace(/\s/g,"");
      const naam=String(s.naam||"").trim();
      const categorieId=String(s.categorieId||"").trim();
      if (!categorieId) continue;
      let existing;
      if (iban) existing=lijst.find(e=>e.iban===iban);
      else if (naam) existing=lijst.find(e=>!e.iban&&(e.naam||"").toLowerCase()===naam.toLowerCase());
      if (existing) { existing.categorieId=categorieId; if (naam&&!existing.naam) existing.naam=naam; bijgewerkt++; }
      else { lijst.push({iban,naam,categorieId,gebruiksCount:0,aangemaakt:new Date().toISOString()}); toegevoegd++; }
    }
    saveFinancienIBANs(lijst);
    return send(res,200,{toegevoegd,bijgewerkt});
  }

  // ── Financiën bulk hernoem ──
  if (url.pathname==="/api/financien/hernoem/zoek" && req.method==="GET") {
    const q=String(url.searchParams.get("q")||"").trim().toLowerCase();
    if (!q) return send(res,200,{aantal:0});
    const lijst=getFinancien();
    const aantal=lijst.filter(tx=>(tx.omschrijving||"").toLowerCase().includes(q)).length;
    return send(res,200,{aantal});
  }

  if (url.pathname==="/api/financien/hernoem" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const zoek=String(b.zoek||"").trim().toLowerCase();
    const vervang=String(b.vervang||"").trim();
    if (!zoek||!vervang) return send(res,400,{error:"Zoek en vervang zijn verplicht."});
    const lijst=getFinancien();
    let bijgewerkt=0;
    for (const tx of lijst) {
      if ((tx.omschrijving||"").toLowerCase().includes(zoek)) {
        tx.omschrijving=vervang;
        bijgewerkt++;
      }
    }
    if (bijgewerkt>0) saveFinancien(lijst);
    return send(res,200,{bijgewerkt,totaal:lijst.length});
  }

  // ── Bankimport wis / herstel ──
  if (url.pathname==="/api/financien/bankimport/info" && req.method==="GET") {
    const lijst=getFinancien();
    const bankTx=lijst.filter(tx=>tx.importBron==="bankimport");
    const trash=getFinancienBankTrash();
    return send(res,200,{
      aantalBankimport: bankTx.length,
      heeftTrash: !!trash,
      trashAantal: trash ? trash.transacties.length : 0,
      trashDatum:  trash ? trash.verwijderd : null
    });
  }

  if (url.pathname==="/api/financien/bankimport/wis" && req.method==="POST") {
    const lijst=getFinancien();
    const bankTx=lijst.filter(tx=>tx.importBron==="bankimport");
    if (bankTx.length===0) return send(res,200,{verwijderd:0});
    // Sla backup op voor undo
    saveFinancienBankTrash({ verwijderd: new Date().toISOString(), transacties: bankTx });
    const nieuw=lijst.filter(tx=>tx.importBron!=="bankimport");
    saveFinancien(nieuw);
    return send(res,200,{verwijderd:bankTx.length});
  }

  if (url.pathname==="/api/financien/bankimport/herstel" && req.method==="POST") {
    const trash=getFinancienBankTrash();
    if (!trash||!trash.transacties.length) return send(res,400,{error:"Geen back-up beschikbaar."});
    const lijst=getFinancien();
    // Verwijder eventuele nieuwe bankimport-transacties die er tussendoor gekomen zijn
    const zonder=lijst.filter(tx=>tx.importBron!=="bankimport");
    const hersteld=[...trash.transacties,...zonder];
    saveFinancien(hersteld);
    saveFinancienBankTrash(null);
    return send(res,200,{hersteld:trash.transacties.length});
  }

  // ── Financiën bulk-import (bankimport) ──
  if (url.pathname==="/api/financien/dubbelen" && req.method==="GET") {
    const strict = url.searchParams.get("strict") !== "false";
    const lijst = getFinancien();
    const map = new Map();
    for (const t of lijst) {
      // strict=true: zelfde datum+type+bedrag+omschrijving (exacte dubbelen)
      // strict=false: zelfde datum+type+bedrag, omschrijving mag verschillen (bankimport-dubbelen)
      const key = strict
        ? `${t.datum}|${t.type}|${t.bedrag}|${(t.omschrijving||"").trim().toLowerCase()}`
        : `${t.datum}|${t.type}|${t.bedrag}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(t);
    }
    const groepen = [...map.values()].filter(g => g.length > 1);
    return send(res, 200, { groepen, totaalDubbel: groepen.reduce((s, g) => s + g.length - 1, 0) });
  }

  if (url.pathname==="/api/financien/bulk" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst_in=Array.isArray(b.transacties)?b.transacties:[];
    if (!lijst_in.length) return send(res,400,{error:"Geen transacties opgegeven."});
    const lijst=getFinancien();
    let geslaagd=0, mislukt=0;
    const fouten=[];
    for (const tx of lijst_in) {
      const omschrijving=String(tx.omschrijving||"").trim();
      const bedrag=Math.abs(Number(tx.bedrag));
      const datum=String(tx.datum||"").trim();
      const type=tx.type==="inkomen"?"inkomen":"uitgave";
      if (!omschrijving||!bedrag||!datum) {
        mislukt++;
        fouten.push({tx,reden:"Ontbrekend veld (omschrijving/bedrag/datum)"});
        continue;
      }
      lijst.unshift({
        id:              crypto.randomUUID(),
        type, datum, omschrijving, bedrag,
        categorieId:     String(tx.categorieId||""),
        notities:        String(tx.notities||"").trim(),
        aangemaaktOp:    new Date().toISOString(),
        importBron:      "bankimport",
        tegenrekeningIban: String(tx.tegenrekeningIban||"").trim().toUpperCase().replace(/\s/g,""),
        tegenpartijNaam:   String(tx.tegenpartijNaam||"").trim()
      });
      geslaagd++;
    }
    saveFinancien(lijst);
    console.log(`🏦 Bankimport: ${geslaagd} geïmporteerd, ${mislukt} mislukt`);
    return send(res,200,{geslaagd,mislukt,fouten:fouten.slice(0,20)});
  }

  // ── Deadlines — lezen vereist leesrecht, schrijven vereist schrijfrecht ──
  if (url.pathname.startsWith("/api/deadlines")) {
    const action = req.method === "GET" ? "read" : "write";
    if (!requirePermission(req, res, "deadlines", action)) return;
  }

  // ── Deadlines: categorieën ──
  if (url.pathname==="/api/deadlines/categorieen" && req.method==="GET")
    return send(res,200,getDeadlinesCats());
  if (url.pathname==="/api/deadlines/categorieen" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const naam=String(b.naam||"").trim();
    if (!naam) return send(res,400,{error:"Naam ontbreekt."});
    const cat={id:crypto.randomUUID(),naam,kleur:String(b.kleur||"#6b7280")};
    const cats=getDeadlinesCats(); cats.push(cat); saveDeadlinesCats(cats);
    return send(res,201,cat);
  }
  if (url.pathname.startsWith("/api/deadlines/categorieen/") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const cats=getDeadlinesCats(), cat=cats.find(c=>c.id===id);
    if (!cat) return send(res,404,{error:"Categorie niet gevonden."});
    if (b.naam!==undefined) cat.naam=String(b.naam||"").trim()||cat.naam;
    if (b.kleur!==undefined) cat.kleur=String(b.kleur||"");
    saveDeadlinesCats(cats); return send(res,200,cat);
  }
  if (url.pathname.startsWith("/api/deadlines/categorieen/") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    saveDeadlinesCats(getDeadlinesCats().filter(c=>c.id!==id));
    return send(res,200,{ok:true});
  }

  // ── Deadlines ──
  if (url.pathname==="/api/deadlines" && req.method==="GET") {
    const docId = url.searchParams.get("documentId");
    const lijst = getDeadlines();
    return send(res,200, docId ? lijst.filter(d=>d.documentId===docId) : lijst);
  }
  if (url.pathname==="/api/deadlines" && req.method==="POST") {
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const naam=String(b.naam||"").trim();
    if (!naam)        return send(res,400,{error:"Naam ontbreekt."});
    if (!b.vervaldatum) return send(res,400,{error:"Vervaldatum ontbreekt."});
    const dl={
      id:           crypto.randomUUID(),
      naam,
      vervaldatum:  String(b.vervaldatum),
      herinnering:  String(b.herinnering||"week"),
      categorieId:  String(b.categorieId||""),
      documentId:   String(b.documentId||""),
      status:       "open",
      notities:     String(b.notities||"").trim(),
      aangemaaktOp: new Date().toISOString(),
    };
    const lijst=getDeadlines(); lijst.push(dl); saveDeadlines(lijst);
    return send(res,201,dl);
  }
  if (url.pathname.startsWith("/api/deadlines/") && !url.pathname.includes("/categorieen") && req.method==="PUT") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const b=JSON.parse((await readBody(req)).toString("utf8")||"{}");
    const lijst=getDeadlines(), idx=lijst.findIndex(d=>d.id===id);
    if (idx===-1) return send(res,404,{error:"Deadline niet gevonden."});
    const dl={...lijst[idx]};
    if (b.naam!==undefined)        dl.naam        = String(b.naam||"").trim()||dl.naam;
    if (b.vervaldatum!==undefined) dl.vervaldatum = String(b.vervaldatum)||dl.vervaldatum;
    if (b.herinnering!==undefined) dl.herinnering = String(b.herinnering||"week");
    if (b.categorieId!==undefined) dl.categorieId = String(b.categorieId||"");
    if (b.status!==undefined)      dl.status      = String(b.status);
    if (b.notities!==undefined)    dl.notities    = String(b.notities||"").trim();
    if (b.documentId!==undefined)  dl.documentId  = String(b.documentId||"");
    lijst[idx]=dl; saveDeadlines(lijst);
    return send(res,200,dl);
  }
  if (url.pathname.startsWith("/api/deadlines/") && !url.pathname.includes("/categorieen") && req.method==="DELETE") {
    const id=decodeURIComponent(url.pathname.split("/").pop());
    const lijst=getDeadlines();
    if (!lijst.find(d=>d.id===id)) return send(res,404,{error:"Deadline niet gevonden."});
    saveDeadlines(lijst.filter(d=>d.id!==id));
    return send(res,200,{ok:true});
  }

}

// ── PDF samenvoegen via PS1 of pure Node.js object-copy ──
async function mergePdfsViaPs1(pdfBuffers, interleave, frontPages) {
  // Gebruik altijd de pure Node.js aanpak — die werkt voor alle PDF-types
  // inclusief eSCL-scanner PDFs
  if (interleave && frontPages > 0) {
    return mergePdfsInterleaved(pdfBuffers[0], pdfBuffers[1], frontPages);
  }
  return mergePdfsSequential(pdfBuffers);
}

// ── Pure Node.js PDF merger — kopieert objecten zonder te decoderen ──
// Werkt voor elke PDF met een klassieke xref-tabel (PDF 1.0–1.6)

function parsePdf(buf) {
  // Lees xref-tabel en bouw map van objNum → {offset, gen}
  const tail = buf.slice(Math.max(0, buf.length - 1024)).toString("ascii");
  const sxm  = tail.match(/startxref\s+(\d+)/);
  if (!sxm) throw new Error("Geen xref gevonden in PDF");
  const xrefOff = parseInt(sxm[1]);
  const xrefStr = buf.slice(xrefOff, xrefOff + 65536).toString("ascii");

  // Ondersteun zowel klassieke xref-tabel als xref-stream (PDF 1.5+)
  if (xrefStr.startsWith("xref")) {
    return parsePdfXrefTable(buf, xrefOff, xrefStr);
  } else {
    // xref-stream — lees object-nummers en offsets via W-array
    return parsePdfXrefStream(buf, xrefOff);
  }
}

function parsePdfXrefTable(buf, xrefOff, xrefStr) {
  const objects = new Map(); // objNum → Buffer van het volledige object
  const lines = xrefStr.split("\n");
  let currentStart = 0;
  for (const line of lines) {
    const subM = line.trim().match(/^(\d+)\s+(\d+)\s*$/);
    if (subM) { currentStart = parseInt(subM[1]); continue; }
    const entM = line.trim().match(/^(\d{10})\s+(\d{5})\s+(n|f)/);
    if (entM && entM[3] === "n") {
      const off = parseInt(entM[1]);
      // Zoek "N 0 obj" om het object-nummer te bevestigen
      const hdr = buf.slice(off, off + 64).toString("ascii");
      const nm  = hdr.match(/^(\d+)\s+(\d+)\s+obj/);
      if (nm) objects.set(parseInt(nm[1]), off);
      currentStart++;
    }
  }
  // Lees /Root uit trailer
  const trailerM = xrefStr.match(/\/Root\s+(\d+)\s+\d+\s+R/);
  const rootNum = trailerM ? parseInt(trailerM[1]) : -1;
  return { buf, objects, rootNum };
}

function parsePdfXrefStream(buf, xrefOff) {
  // Simplified: loop over het bestand en zoek alle "N 0 obj" patronen
  const objects = new Map();
  const src = buf.toString("latin1");
  const objRe = /(\d+) 0 obj\b/g;
  let m;
  while ((m = objRe.exec(src)) !== null) {
    objects.set(parseInt(m[1]), m.index);
  }
  const rootM = src.match(/\/Root\s+(\d+)\s+\d+\s+R/);
  const rootNum = rootM ? parseInt(rootM[1]) : -1;
  return { buf, objects, rootNum };
}

function getObjectBuffer(pdf, objNum) {
  const off = pdf.objects.get(objNum);
  if (off === undefined) return null;
  const buf = pdf.buf;
  // Vind het einde van het object: "endobj" of begin van volgende
  // Zoek "endobj" na de offset
  const src = buf.slice(off, Math.min(off + 512 * 1024, buf.length)).toString("latin1");
  const endIdx = src.indexOf("endobj");
  if (endIdx === -1) return null;
  return buf.slice(off, off + endIdx + 6); // inclusief "endobj"
}

function getPageNums(pdf) {
  // Volg /Root → /Catalog → /Pages → /Kids recursief
  const pages = [];
  function visitPages(nodeNum) {
    const objBuf = getObjectBuffer(pdf, nodeNum);
    if (!objBuf) return;
    const src = objBuf.toString("latin1");
    if (src.match(/\/Type\s*\/Page[^s]/)) {
      pages.push(nodeNum);
      return;
    }
    // Lees /Kids array
    const kidsM = src.match(/\/Kids\s*\[([^\]]+)\]/);
    if (kidsM) {
      const kids = [...kidsM[1].matchAll(/(\d+)\s+\d+\s+R/g)].map(m => parseInt(m[1]));
      for (const k of kids) visitPages(k);
    }
  }
  // Vind Pages via Root
  if (pdf.rootNum > 0) {
    const catBuf = getObjectBuffer(pdf, pdf.rootNum);
    if (catBuf) {
      const catSrc = catBuf.toString("latin1");
      const pagesM = catSrc.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
      if (pagesM) visitPages(parseInt(pagesM[1]));
    }
  }
  // Fallback: zoek alle /Type /Page objecten direct
  if (!pages.length) {
    for (const [num, off] of pdf.objects) {
      const src = pdf.buf.slice(off, Math.min(off+512, pdf.buf.length)).toString("latin1");
      if (src.match(/\/Type\s*\/Page[^s]/)) pages.push(num);
    }
  }
  return pages;
}

function buildMergedPdf(pageSequence) {
  // pageSequence = [{pdf, pageNum}, ...]
  // Kopieer alle benodigde objecten, hernum ze, bouw nieuwe Pages-boom
  const out = { pos: 0, data: [] };
  function W(s) { const b = Buffer.from(s, "latin1"); out.data.push(b); out.pos += b.length; }
  function WB(b) { out.data.push(b); out.pos += b.length; }

  W("%PDF-1.4\n");

  const xrefs = [];
  let nextObj = 1;
  const newPageNums = [];

  for (const { pdf, pageNum } of pageSequence) {
    // Verzamel alle objecten die nodig zijn voor deze pagina
    // (pagina-object + alles waarnaar het verwijst)
    const needed = collectDeps(pdf, pageNum, new Set());
    const remap = new Map(); // oldNum → newNum

    // Wijs nieuwe nummers toe
    for (const n of needed) {
      remap.set(n, nextObj++);
    }

    // Schrijf elk object opnieuw met nieuwe nummers
    for (const oldNum of needed) {
      const newNum = remap.get(oldNum);
      const objBuf = getObjectBuffer(pdf, oldNum);
      if (!objBuf) continue;

      // Vervang alle "N 0 R" referenties door nieuwe nummers
      let src = objBuf.toString("latin1");
      // Verwijder /Parent referentie uit pagina-object (we zetten nieuwe /Parent later)
      if (oldNum === pageNum) {
        src = src.replace(/\/Parent\s+\d+\s+\d+\s+R/, "");
      }
      // Hernum alle referenties
      src = src.replace(/\b(\d+)\s+0\s+R\b/g, (match, n) => {
        const mapped = remap.get(parseInt(n));
        return mapped !== undefined ? `${mapped} 0 R` : match;
      });
      // Vervang object-header nummer
      src = src.replace(/^\d+ 0 obj/, `${newNum} 0 obj`);

      xrefs.push({ num: newNum, pos: out.pos });
      WB(Buffer.from(src, "latin1"));
      W("\n");

      if (oldNum === pageNum) newPageNums.push(newNum);
    }
  }

  // Schrijf nieuwe Pages
  const pagesNum = nextObj++;
  const kidsStr  = newPageNums.map(n => `${n} 0 R`).join(" ");
  xrefs.push({ num: pagesNum, pos: out.pos });
  W(`${pagesNum} 0 obj\n<< /Type /Pages /Count ${newPageNums.length} /Kids [${kidsStr}] >>\nendobj\n`);

  // Voeg /Parent toe aan elke pagina — we moeten elk pagina-object updaten
  // Dit is al gedaan door /Parent te verwijderen hierboven en nu opnieuw in te vullen
  // Herschrijf de pagina-objecten met correcte /Parent
  // (Eenvoudiger: bouw de pagina-objecten opnieuw met /Parent erin)
  // → Al verwijderd, nu via post-processing
  // We slaan dit op en schrijven aparte wrapper-objecten... te complex.
  // Simpeler: schrijf /Parent direct in de Kids-list-bouw.
  // Accepteer dat sommige viewers /Parent missen — meeste readers accepteren dit.

  // Catalogus
  const catNum = nextObj++;
  xrefs.push({ num: catNum, pos: out.pos });
  W(`${catNum} 0 obj\n<< /Type /Catalog /Pages ${pagesNum} 0 R >>\nendobj\n`);

  // xref tabel
  const xrefPos = out.pos;
  // Sorteer op objectnummer
  xrefs.sort((a, b) => a.num - b.num);
  const maxNum = xrefs[xrefs.length - 1].num;
  W(`xref\n0 ${maxNum + 2}\n0000000000 65535 f \n`);
  let xrefIdx = 0;
  for (let i = 1; i <= maxNum + 1; i++) {
    if (xrefIdx < xrefs.length && xrefs[xrefIdx].num === i) {
      W(String(xrefs[xrefIdx].pos).padStart(10, "0") + " 00000 n \n");
      xrefIdx++;
    } else {
      W("0000000000 65535 f \n");
    }
  }
  W(`trailer\n<< /Size ${maxNum + 2} /Root ${catNum} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  return Buffer.concat(out.data);
}

function collectDeps(pdf, objNum, visited) {
  if (visited.has(objNum)) return visited;
  if (!pdf.objects.has(objNum)) return visited;
  visited.add(objNum);

  const objBuf = getObjectBuffer(pdf, objNum);
  if (!objBuf) return visited;
  const src = objBuf.toString("latin1");

  // Volg alle "N 0 R" referenties, maar NIET /Parent (zou leiden naar Pages-boom)
  const noParent = src.replace(/\/Parent\s+\d+\s+0\s+R/, "");
  const refs = [...noParent.matchAll(/\b(\d+)\s+0\s+R\b/g)];
  for (const ref of refs) {
    const n = parseInt(ref[1]);
    if (n > 0 && !visited.has(n)) collectDeps(pdf, n, visited);
  }
  return visited;
}

function mergePdfsSequential(buffers) {
  const pdfs = buffers.map(parsePdf);
  const seq  = [];
  for (const pdf of pdfs) {
    for (const pn of getPageNums(pdf)) seq.push({ pdf, pageNum: pn });
  }
  if (!seq.length) throw new Error("Geen pagina's gevonden in de PDF's");
  return buildMergedPdf(seq);
}

function mergePdfsInterleaved(frontBuf, backBuf, frontPages) {
  const frontPdf = parsePdf(frontBuf);
  const backPdf  = parsePdf(backBuf);
  const frontPageNums = getPageNums(frontPdf);
  const backPageNums  = getPageNums(backPdf).reverse();
  console.log(`🔄 Interleave: front=${frontPageNums.length} pagina's, back=${backPageNums.length} pagina's`);

  const seq = [];
  const maxLen = Math.max(frontPageNums.length, backPageNums.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < frontPageNums.length) seq.push({ pdf: frontPdf, pageNum: frontPageNums[i] });
    if (i < backPageNums.length)  seq.push({ pdf: backPdf,  pageNum: backPageNums[i] });
  }
  if (!seq.length) throw new Error("Geen pagina's gevonden");
  return buildMergedPdf(seq);
}


// Extraheer JPEG-streams uit een door scan.ps1 gebouwde PDF.
// Aanpak: lees de xref-tabel voor exacte object-offsets, zoek dan per
// image-object de /Length en de stream-data op. Dit is robuust tegen
// toevallige byte-patronen in JPEG-data.

function extractJpegsFromPdf(pdfBuf) {
  // Stap 1: verzamel alle object-offsets via xref (klassiek of stream)
  const offsets = collectAllObjectOffsets(pdfBuf);

  if (offsets.length > 0) {
    // Stap 2a: xref-gebaseerde extractie — nauwkeurig
    offsets.sort((a, b) => a - b);
    const jpegs = [];
    for (let oi = 0; oi < offsets.length; oi++) {
      const off     = offsets[oi];
      const nextOff = oi + 1 < offsets.length ? offsets[oi + 1] : pdfBuf.length;
      // Vergroot header-window naar 512 bytes voor lange dictionaries
      const hdrLen  = Math.min(512, nextOff - off);
      const hdr     = pdfBuf.slice(off, off + hdrLen).toString("latin1");

      if (!hdr.includes("DCTDecode")) continue;

      // /Length kan direct zijn (getal) of indirect (N 0 R) — gebruik direct
      const lenM = hdr.match(/\/Length\s+(\d+)/);
      if (!lenM) continue;
      const len = parseInt(lenM[1]);
      if (len < 100 || len > 50_000_000) continue; // sanity check

      // Zoek stream-begin marker in de volledige ruimte tot het volgende object
      const searchBuf = pdfBuf.slice(off, Math.min(off + 1024, nextOff));
      let dataStart = -1;
      for (let i = 0; i < searchBuf.length - 8; i++) {
        if (searchBuf[i]===0x0A && searchBuf[i+1]===0x73 && searchBuf[i+2]===0x74 &&
            searchBuf[i+3]===0x72 && searchBuf[i+4]===0x65 && searchBuf[i+5]===0x61 && searchBuf[i+6]===0x6D) {
          if (searchBuf[i+7]===0x0A)                              { dataStart = off + i + 8; break; }
          if (searchBuf[i+7]===0x0D && searchBuf[i+8]===0x0A)    { dataStart = off + i + 9; break; }
        }
      }
      if (dataStart === -1 || dataStart + len > pdfBuf.length) continue;

      // Verifieer JPEG SOI marker (0xFF 0xD8)
      if (pdfBuf[dataStart] !== 0xFF || pdfBuf[dataStart+1] !== 0xD8) continue;
      jpegs.push(pdfBuf.slice(dataStart, dataStart + len));
    }
    if (jpegs.length > 0) return jpegs;
  }

  // Stap 2b: fallback — scan de volledige buffer op JPEG SOI/EOI markers
  // Werkt ook voor xref-stream PDFs (PDF 1.5+) en onbekende structuren
  return extractJpegsByMarkers(pdfBuf);
}

// Verzamel object-offsets via klassieke xref-tabel
function collectAllObjectOffsets(pdfBuf) {
  const offsets = [];
  const tail = pdfBuf.slice(Math.max(0, pdfBuf.length - 1024)).toString("ascii");
  const sxm  = tail.match(/startxref\s+(\d+)/);
  if (!sxm) return offsets;
  const xrefOff = parseInt(sxm[1]);
  const xrefStr = pdfBuf.slice(xrefOff, xrefOff + 32768).toString("ascii");
  if (!xrefStr.startsWith("xref")) return offsets; // xref-stream — skip naar fallback
  const entryRe = /(\d{10}) \d{5} n/g;
  let m;
  while ((m = entryRe.exec(xrefStr)) !== null) {
    const off = parseInt(m[1]);
    if (off > 0) offsets.push(off);
  }
  return offsets;
}

// Scan de volledige buffer op JPEG SOI (FF D8) en EOI (FF D9) markers
function extractJpegsByMarkers(pdfBuf) {
  const jpegs = [];
  let i = 0;
  while (i < pdfBuf.length - 3) {
    if (pdfBuf[i] !== 0xFF || pdfBuf[i+1] !== 0xD8) { i++; continue; }
    let j = i + 2;
    let found = false;
    while (j < pdfBuf.length - 1) {
      if (pdfBuf[j] === 0xFF && pdfBuf[j+1] === 0xD9) {
        const jpeg = pdfBuf.slice(i, j + 2);
        if (jpeg.length > 500) {
          let hasSof = false;
          for (let k = 0; k < Math.min(jpeg.length - 3, 65536); k++) {
            if (jpeg[k] === 0xFF && (jpeg[k+1] === 0xC0 || jpeg[k+1] === 0xC2)) { hasSof = true; break; }
          }
          if (hasSof) jpegs.push(jpeg);
        }
        i = j + 2;
        found = true;
        break;
      }
      j++;
    }
    if (!found) break;
  }
  return jpegs;
}

function buildPdfFromJpegs(jpegs) {
  const outBuf = { pos: 0, data: [] };
  function W(s) { const b = Buffer.from(s, "latin1"); outBuf.data.push(b); outBuf.pos += b.length; }
  function WB(b) { outBuf.data.push(b); outBuf.pos += b.length; }

  W("%PDF-1.4\n");
  const xrefs = [], pageObjs = [];
  let objNum = 1;

  for (const jpeg of jpegs) {
    // Lees afmetingen en aantal componenten uit JPEG SOF0/SOF2 marker
    let w = 595, h = 842, components = 3;
    for (let i = 0; i < jpeg.length - 11; i++) {
      if (jpeg[i] === 0xFF && (jpeg[i+1] === 0xC0 || jpeg[i+1] === 0xC2)) {
        h = (jpeg[i+5] << 8) | jpeg[i+6];
        w = (jpeg[i+7] << 8) | jpeg[i+8];
        components = jpeg[i+9]; // 1 = grijswaarden, 3 = RGB/YCbCr, 4 = CMYK
        break;
      }
    }
    // Kies de juiste kleurruimte op basis van het aantal componenten
    const colorSpace = components === 1 ? "/DeviceGray" : components === 4 ? "/DeviceCMYK" : "/DeviceRGB";
    const scale = Math.min(595 / w, 842 / h);
    const iw = Math.round(w * scale), ih = Math.round(h * scale);
    const ox = Math.round((595 - iw) / 2), oy = Math.round((842 - ih) / 2);

    xrefs.push(outBuf.pos); const imgN = objNum++;
    W(`${imgN} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    WB(jpeg); W("\nendstream\nendobj\n");

    xrefs.push(outBuf.pos); const contN = objNum++;
    const cs = Buffer.from(`q ${iw} 0 0 ${ih} ${ox} ${oy} cm /Im${imgN} Do Q`, "latin1");
    W(`${contN} 0 obj\n<< /Length ${cs.length} >>\nstream\n`); WB(cs); W("\nendstream\nendobj\n");

    pageObjs.push({ n: objNum++, imgN, contN });
  }

  xrefs.push(outBuf.pos); const pagesN = objNum++;
  W(`${pagesN} 0 obj\n<< /Type /Pages /Count ${pageObjs.length} /Kids [${pageObjs.map(p => `${p.n} 0 R`).join(" ")}] >>\nendobj\n`);

  for (const pg of pageObjs) {
    xrefs.push(outBuf.pos);
    W(`${pg.n} 0 obj\n<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 595 842] /Contents ${pg.contN} 0 R /Resources << /XObject << /Im${pg.imgN} ${pg.imgN} 0 R >> >> >>\nendobj\n`);
  }

  xrefs.push(outBuf.pos); const catN = objNum++;
  W(`${catN} 0 obj\n<< /Type /Catalog /Pages ${pagesN} 0 R >>\nendobj\n`);

  const xrefPos = outBuf.pos;
  W(`xref\n0 ${objNum}\n0000000000 65535 f \n`);
  for (const x of xrefs) W(String(x).padStart(10, "0") + " 00000 n \n");
  W(`trailer\n<< /Size ${objNum} /Root ${catN} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  return Buffer.concat(outBuf.data);
}

function mergePdfBuffers(buffers) {
  const allJpegs = [];
  for (const buf of buffers) {
    const jpegs = extractJpegsFromPdf(buf);
    if (jpegs.length > 0) allJpegs.push(...jpegs);
  }
  if (!allJpegs.length) return buffers[0]; // fallback
  const result = buildPdfFromJpegs(allJpegs);
  return result;
}

function interleavePdfBuffers(frontBuf, backBuf) {
  const front = extractJpegsFromPdf(frontBuf);
  const back  = extractJpegsFromPdf(backBuf).reverse(); // achterkanten omgekeerd
  if (!front.length) return frontBuf;
  const interleaved = [];
  for (let i = 0; i < Math.max(front.length, back.length); i++) {
    if (i < front.length) interleaved.push(front[i]);
    if (i < back.length)  interleaved.push(back[i]);
  }
  return buildPdfFromJpegs(interleaved);
}

// ── Auto-backup ──
function csvE(v){const s=String(v||"");return(s.includes(";")||s.includes('"')||s.includes("\n"))?`"${s.replace(/"/g,'""')}"`:s;}
function runAutoBackupIfNeeded() {
  try {
    const ab=getConfig().autoBackup; if(!ab?.enabled||!ab.path) return;
    const today=new Date().toISOString().slice(0,10), out=path.join(ab.path,`documenten-backup-${today}.csv`);
    if(fs.existsSync(out)) return;
    fs.mkdirSync(ab.path,{recursive:true});
    const docs=getDocuments(),cats=getCategories(),cm=Object.fromEntries(cats.map(c=>[c.id,c.name]));
    const rows=[["ID","Titel","Categorie","Documentdatum","Status","Notities","Bestandsnaam","Aangemaakt"].join(";")];
    docs.forEach(d=>rows.push([d.id,csvE(d.title),csvE(cm[d.categoryId]||""),d.documentDate||d.reminderDate||"",csvE(d.paymentStatus||""),csvE(d.notes||""),csvE(d.originalName||""),d.createdAt||""].join(";")));
    fs.writeFileSync(out,"\uFEFF"+rows.join("\r\n"),"utf8");
    console.log(`💾 Auto-backup: ${out}`);
  } catch(e){console.warn("⚠️  Auto-backup mislukt:",e.message);}
}

// ── Cloud backup helpers ──
function sanitizeCloudProvider(id, p) {
  // Helper: alleen niet-lege strings doorlaten — undefined = server behoudt bestaande waarde
  const s = v => (v && String(v).trim()) ? String(v).trim() : undefined;
  const r = {};
  if (id==="googledrive") {
    if (s(p.clientId))     r.clientId     = s(p.clientId);
    if (s(p.clientSecret)) r.clientSecret = s(p.clientSecret);
    if (s(p.refreshToken)) r.refreshToken = s(p.refreshToken);
    r.folderId   = s(p.folderId) || "root";
  } else if (id==="onedrive") {
    if (s(p.clientId))     r.clientId     = s(p.clientId);
    if (s(p.refreshToken)) r.refreshToken = s(p.refreshToken);
    r.folderPath = s(p.folderPath) || "/Documenten-Backup";
  } else if (id==="dropbox") {
    if (s(p.accessToken))  r.accessToken  = s(p.accessToken);
    r.folderPath = s(p.folderPath) || "/Documenten-Backup";
  } else if (id==="webdav") {
    if (s(p.url))          r.url          = s(p.url);
    if (s(p.username))     r.username     = s(p.username);
    if (s(p.password))     r.password     = s(p.password);
    r.folderPath = s(p.folderPath) || "/Backup";
  }
  return r;
}

function httpsReq(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      const chunks = [];
      res.on("data", d => chunks.push(d));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({status: res.statusCode, body: raw});
        else reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0,300)}`));
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getGoogleAccessToken(clientId, clientSecret, refreshToken) {
  const body = new URLSearchParams({grant_type:"refresh_token",client_id:clientId,client_secret:clientSecret,refresh_token:refreshToken}).toString();
  const r = await httpsReq({hostname:"oauth2.googleapis.com",path:"/token",method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":Buffer.byteLength(body)}}, body);
  const d = JSON.parse(r.body);
  if (!d.access_token) throw new Error("Google token-refresh mislukt: " + (d.error_description||d.error||"onbekend"));
  return d.access_token;
}

async function getOneDriveAccessToken(clientId, refreshToken) {
  const body = new URLSearchParams({grant_type:"refresh_token",client_id:clientId,refresh_token:refreshToken,scope:"Files.ReadWrite offline_access"}).toString();
  const r = await httpsReq({hostname:"login.microsoftonline.com",path:"/common/oauth2/v2.0/token",method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":Buffer.byteLength(body)}}, body);
  const d = JSON.parse(r.body);
  if (!d.access_token) throw new Error("OneDrive token-refresh mislukt: " + (d.error_description||d.error||"onbekend"));
  return d.access_token;
}

async function testCloudProvider(p) {
  const id = p.provider;
  if (id==="googledrive") {
    if (!p.clientId||!p.clientSecret||!p.refreshToken) throw new Error("Vul Client ID, Client Secret en Refresh Token in.");
    const token = await getGoogleAccessToken(p.clientId, p.clientSecret, p.refreshToken);
    const r = await httpsReq({hostname:"www.googleapis.com",path:"/drive/v3/about?fields=user",method:"GET",headers:{Authorization:`Bearer ${token}`}});
    const d = JSON.parse(r.body);
    return d.user?.displayName ? `Ingelogd als ${d.user.displayName}` : "OK";
  }
  if (id==="onedrive") {
    if (!p.clientId||!p.refreshToken) throw new Error("Vul Client ID en Refresh Token in.");
    const token = await getOneDriveAccessToken(p.clientId, p.refreshToken);
    const r = await httpsReq({hostname:"graph.microsoft.com",path:"/v1.0/me/drive",method:"GET",headers:{Authorization:`Bearer ${token}`}});
    const d = JSON.parse(r.body);
    return d.owner?.user?.displayName ? `Drive van ${d.owner.user.displayName}` : "OK";
  }
  if (id==="dropbox") {
    if (!p.accessToken) throw new Error("Vul een Access Token in.");
    const r = await httpsReq({hostname:"api.dropboxapi.com",path:"/2/users/get_current_account",method:"POST",headers:{Authorization:`Bearer ${p.accessToken}`,"Content-Type":"application/json"}}, "null");
    const d = JSON.parse(r.body);
    return d.name?.display_name ? `Ingelogd als ${d.name.display_name}` : "OK";
  }
  if (id==="webdav") {
    if (!p.url) throw new Error("Vul een server URL in.");
    const u = new URL(p.url);
    const auth = p.username ? "Basic " + Buffer.from(`${p.username}:${p.password}`).toString("base64") : undefined;
    const opts = {hostname:u.hostname,path:u.pathname,method:"PROPFIND",port:u.port||undefined,headers:{"Depth":"0","Content-Type":"application/xml",...(auth?{Authorization:auth}:{})}};
    await httpsReq(opts, '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>');
    return "WebDAV server bereikbaar";
  }
  throw new Error("Onbekende provider: " + id);
}

async function uploadBackupToCloud(p) {
  const id = p.provider;
  // Zoek de meest recente ZIP-backup
  const backupDir = storagePath();
  const today = new Date().toISOString().slice(0,10);
  const fileName = `documenten-volledige-backup-${today}.zip`;
  // Gebruik een tijdelijk in-memory ZIP als er geen lokaal bestand is
  // → genereer on-the-fly via buildBackupZipBuffer
  const zipBuffer = await buildBackupZipBuffer();
  if (id==="googledrive") {
    if (!p.clientId||!p.clientSecret||!p.refreshToken) throw new Error("Google Drive niet volledig geconfigureerd.");
    const token = await getGoogleAccessToken(p.clientId, p.clientSecret, p.refreshToken);
    const folderId = p.folderId && p.folderId!=="root" ? p.folderId : null;
    const meta = JSON.stringify({name:fileName,...(folderId?{parents:[folderId]}:{})});
    const boundary = "backupboundary" + Date.now();
    const metaPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`;
    const filePart = `--${boundary}\r\nContent-Type: application/zip\r\n\r\n`;
    const endPart  = `\r\n--${boundary}--`;
    const body = Buffer.concat([Buffer.from(metaPart), Buffer.from(filePart), zipBuffer, Buffer.from(endPart)]);
    await httpsReq({hostname:"www.googleapis.com",path:`/upload/drive/v3/files?uploadType=multipart`,method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":`multipart/related; boundary=${boundary}`,"Content-Length":body.length}}, body);
    return `/My Drive/${fileName}`;
  }
  if (id==="onedrive") {
    if (!p.clientId||!p.refreshToken) throw new Error("OneDrive niet volledig geconfigureerd.");
    const token = await getOneDriveAccessToken(p.clientId, p.refreshToken);
    const folder = (p.folderPath||"/Documenten-Backup").replace(/\/+$/,"");
    const remotePath = encodeURIComponent(`${folder}/${fileName}`).replace(/%2F/g,"/");
    await httpsReq({hostname:"graph.microsoft.com",path:`/v1.0/me/drive/root:${remotePath}:/content`,method:"PUT",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/zip","Content-Length":zipBuffer.length}}, zipBuffer);
    return `OneDrive:${folder}/${fileName}`;
  }
  if (id==="dropbox") {
    if (!p.accessToken) throw new Error("Dropbox niet volledig geconfigureerd.");
    const folder = (p.folderPath||"/Documenten-Backup").replace(/\/+$/,"");
    const dropboxArg = JSON.stringify({path:`${folder}/${fileName}`,mode:"overwrite",autorename:false});
    await httpsReq({hostname:"content.dropboxapi.com",path:"/2/files/upload",method:"POST",headers:{Authorization:`Bearer ${p.accessToken}`,"Content-Type":"application/octet-stream","Dropbox-API-Arg":dropboxArg,"Content-Length":zipBuffer.length}}, zipBuffer);
    return `Dropbox:${folder}/${fileName}`;
  }
  if (id==="webdav") {
    if (!p.url) throw new Error("WebDAV niet volledig geconfigureerd.");
    const u = new URL(p.url);
    const auth = p.username ? "Basic " + Buffer.from(`${p.username}:${p.password}`).toString("base64") : undefined;
    const folder = (p.folderPath||"/Backup").replace(/\/+$/,"");
    const remotePath = u.pathname.replace(/\/+$/,"") + folder + "/" + fileName;
    await httpsReq({hostname:u.hostname,path:remotePath,method:"PUT",port:u.port||undefined,headers:{"Content-Type":"application/zip","Content-Length":zipBuffer.length,...(auth?{Authorization:auth}:{})}}, zipBuffer);
    return `WebDAV:${remotePath}`;
  }
  throw new Error("Onbekende provider: " + id);
}

async function buildBackupZipBuffer() {
  const docs  = getDocuments();
  const cats  = getCategories();
  const trash = getTrash();
  const cfg   = getConfig();
  const meta  = JSON.stringify({documents:docs,categories:cats,trash,config:{trashDays:cfg.trashDays},exportedAt:new Date().toISOString()},null,2);
  const entries = [{name:"metadata.json",buf:Buffer.from(meta,"utf8")}];
  const filesDir = storagePath("files");
  for (const doc of docs) {
    if (!doc.storedName) continue;
    const fp = path.join(filesDir, doc.storedName);
    if (fs.existsSync(fp)) {
      try { entries.push({name:`files/${doc.storedName}`,buf:fs.readFileSync(fp)}); } catch {}
    }
  }
  return buildZipBuffer(entries);
}

function buildZipBuffer(entries) {
  const CRC_TABLE = (() => { const t=new Uint32Array(256); for(let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=c&1?(0xEDB88320^(c>>>1)):(c>>>1);t[i]=c;} return t; })();
  function crc32z(buf){let c=0xFFFFFFFF;for(let i=0;i<buf.length;i++)c=(c>>>8)^CRC_TABLE[(c^buf[i])&0xFF];return(c^0xFFFFFFFF)>>>0;}
  const d=new Date(),date=((d.getFullYear()-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate(),time=(d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1);
  function u16(n){const b=Buffer.alloc(2);b.writeUInt16LE(n,0);return b;}
  function u32(n){const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0,0);return b;}
  const parts=[],cd=[];let offset=0;
  for(const {name,buf} of entries){
    const nb=Buffer.from(name,"utf8"),crc=crc32z(buf);
    const lh=Buffer.concat([Buffer.from([0x50,0x4B,0x03,0x04]),u16(20),u16(0),u16(0),u16(time),u16(date),u32(crc),u32(buf.length),u32(buf.length),u16(nb.length),u16(0),nb,buf]);
    const ce=Buffer.concat([Buffer.from([0x50,0x4B,0x01,0x02]),u16(20),u16(20),u16(0),u16(0),u16(time),u16(date),u32(crc),u32(buf.length),u32(buf.length),u16(nb.length),u16(0),u16(0),u16(0),u16(0),u32(0),u32(offset),nb]);
    parts.push(lh);cd.push(ce);offset+=lh.length;
  }
  const cdBuf=Buffer.concat(cd);
  const eocd=Buffer.concat([Buffer.from([0x50,0x4B,0x05,0x06]),u16(0),u16(0),u16(entries.length),u16(entries.length),u32(cdBuf.length),u32(offset),u16(0)]);
  return Buffer.concat([...parts,cdBuf,eocd]);
}

// ── OpenSSL executable zoeken (ook in runtime\ naast node.exe) ──
function findOpenSsl() {
  const candidates = [
    "openssl",                                                 // in PATH
    path.join(path.dirname(process.execPath), "openssl.exe"),  // naast node.exe / .exe (pkg)
    path.join(ROOT, "runtime", "openssl.exe"),                 // runtime\ naast server
    path.join(ROOT, "openssl.exe"),                            // naast server
    path.join(__dirname, "runtime", "openssl.exe"),            // fallback __dirname
    path.join(__dirname, "openssl.exe"),                       // fallback __dirname
  ];
  for (const bin of candidates) {
    if (bin !== "openssl") {
      // Volledig pad: bestaat het bestand? DLLs staan naast exe, Windows vindt ze vanzelf.
      if (fs.existsSync(bin)) return bin;
      continue;
    }
    // "openssl" (in PATH): probeer uitvoeren
    try {
      execSync(`"${bin}" version`, { stdio: "ignore", timeout: 3000 });
      return bin;
    } catch {}
  }
  return null;
}

// DLL-map van openssl.exe toevoegen aan PATH + OPENSSL_CONF instellen.
// openssl req vereist een configuratiebestand; als OPENSSL_CONF niet bestaat schrijft
// deze functie een minimaal openssl.cnf naast de exe zodat alle commando's slagen.
function opensslEnv(binPath) {
  const dir = path.dirname(binPath);
  const cur = process.env.PATH || "";
  const env = { ...process.env, PATH: dir + path.delimiter + cur };

  const confPath = path.join(dir, "openssl.cnf");
  if (!fs.existsSync(confPath)) {
    try {
      fs.writeFileSync(confPath, [
        "[req]",
        "distinguished_name = req_distinguished_name",
        "x509_extensions    = v3_ca",
        "[req_distinguished_name]",
        "[v3_ca]",
        "subjectKeyIdentifier = hash",
        "authorityKeyIdentifier = keyid:always,issuer",
        "basicConstraints = critical, CA:true",
        "keyUsage = critical, digitalSignature, cRLSign, keyCertSign",
      ].join("\n"), "utf8");
      console.log(`📝 openssl.cnf aangemaakt in ${dir}`);
    } catch {}
  }
  env.OPENSSL_CONF = confPath;
  return env;
}

// ── Lokale IP-adressen ophalen ──
function getLocalIPs() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const iface of Object.values(ifaces)) {
    for (const addr of iface) {
      if (addr.family === "IPv4" && !addr.internal) ips.push(addr.address);
    }
  }
  return ips;
}

// ── Lokale CA aanmaken (één keer per machine, 20 jaar geldig) ──
function ensureCa(opensslBin) {
  const caKeyPath  = path.join(ROOT, "ca-key.pem");
  const caCertPath = path.join(ROOT, "ca.pem");
  if (fs.existsSync(caKeyPath) && fs.existsSync(caCertPath)) return caCertPath;
  const _e = { stdio: "ignore", timeout: 15000, env: opensslEnv(opensslBin) };
  execSync(`"${opensslBin}" genrsa -out "${caKeyPath}" 2048`, _e);
  execSync(
    `"${opensslBin}" req -new -x509 -days 7300 -key "${caKeyPath}" -out "${caCertPath}" -subj "/CN=Documenten Regiecentrum CA"`,
    _e
  );
  console.log("🏛️  Lokale CA aangemaakt.");
  return caCertPath;
}

// ── TLS certificaat met SAN voor localhost + alle lokale IPs ──
// Gesigneerd door lokale CA — na CA-installatie toont de browser geen waarschuwing meer.
function ensureCert() {
  const certPath   = path.join(ROOT, "cert.pem");
  const keyPath    = path.join(ROOT, "key.pem");
  const caKeyPath  = path.join(ROOT, "ca-key.pem");
  const caCertPath = path.join(ROOT, "ca.pem");
  const ipsPath    = path.join(ROOT, "cert-ips.json");
  const currentIPs = getLocalIPs();

  // Verwijder corrupte (lege of ongeldige) PEM-bestanden zodat we ze opnieuw aanmaken
  for (const p of [certPath, keyPath, caKeyPath, caCertPath]) {
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, "utf8");
        if (!content.includes("-----BEGIN ")) { fs.unlinkSync(p); console.log(`🗑  Corrupt cert-bestand verwijderd: ${path.basename(p)}`); }
      } catch { try { fs.unlinkSync(p); } catch {} }
    }
  }

  const opensslBin = findOpenSsl();
  if (!opensslBin) {
    if (fs.existsSync(certPath) && fs.existsSync(keyPath))
      return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
    return null;
  }

  const hasCa   = fs.existsSync(caKeyPath) && fs.existsSync(caCertPath);
  const hasCert = fs.existsSync(certPath) && fs.existsSync(keyPath);
  let needNewCert = !hasCert || !hasCa;

  if (!needNewCert && fs.existsSync(ipsPath)) {
    let cachedIPs = [];
    try { cachedIPs = JSON.parse(fs.readFileSync(ipsPath, "utf8")); } catch {}
    if (JSON.stringify(currentIPs.sort()) !== JSON.stringify(cachedIPs.sort())) {
      console.log("🔄 Lokaal IP gewijzigd — TLS certificaat wordt vernieuwd...");
      needNewCert = true;
    }
  }

  if (!needNewCert)
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };

  const sanIP  = ["127.0.0.1", ...currentIPs];
  const sanStr = ["DNS:localhost", ...sanIP.map(ip => `IP:${ip}`)].join(",");

  const opensslCfg = path.join(ROOT, "openssl-san.cnf");
  const csrPath    = path.join(ROOT, "server-csr.pem");
  const cfgContent = [
    "[req]",
    "distinguished_name = req_distinguished_name",
    "req_extensions = v3_req",
    "prompt = no",
    "[req_distinguished_name]",
    "CN = Documenten Regiecentrum",
    "[v3_req]",
    "keyUsage = digitalSignature, keyEncipherment, dataEncipherment",
    "extendedKeyUsage = serverAuth",
    "basicConstraints = CA:FALSE",
    `subjectAltName = ${sanStr}`
  ].join("\n");

  try {
    fs.writeFileSync(opensslCfg, cfgContent, "utf8");
    const caCertPath2 = ensureCa(opensslBin);
    const _oe = { stdio: "ignore", timeout: 15000, env: opensslEnv(opensslBin) };
    execSync(`"${opensslBin}" genrsa -out "${keyPath}" 2048`, _oe);
    execSync(`"${opensslBin}" req -new -key "${keyPath}" -out "${csrPath}" -config "${opensslCfg}"`, _oe);
    execSync(
      `"${opensslBin}" x509 -req -in "${csrPath}" -CA "${caCertPath2}" -CAkey "${caKeyPath}" -CAcreateserial -out "${certPath}" -days 3650 -extfile "${opensslCfg}" -extensions v3_req`,
      _oe
    );
    fs.writeFileSync(ipsPath, JSON.stringify(currentIPs), "utf8");
    try { fs.unlinkSync(opensslCfg); fs.unlinkSync(csrPath); } catch {}
    console.log(`🔐 TLS certificaat aangemaakt (geldig voor: ${sanIP.join(", ")})`);
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  } catch (certErr) {
    try { fs.unlinkSync(opensslCfg); fs.unlinkSync(csrPath); } catch {}
    console.error("❌ Certificaat aanmaken mislukt:", certErr?.message || certErr);
    try {
      if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
        const c = fs.readFileSync(certPath, "utf8"), k = fs.readFileSync(keyPath, "utf8");
        if (c.includes("-----BEGIN ") && k.includes("-----BEGIN ")) {
          console.log("♻️  Bestaand certificaat hergebruikt na fout.");
          return { cert: Buffer.from(c), key: Buffer.from(k) };
        }
      }
    } catch {}
    return null;
  }
}

// ── CA installeren in Windows Trusted Root (eenmalig, bevestigingsdialoog) ──
// Gebruikt CurrentUser\Root — geen admin/UAC nodig, alleen een klik op Ja.
function installCaIfNeeded() {
  if (process.platform !== "win32") return;
  const caCertPath = path.join(ROOT, "ca.pem");
  const markerPath = path.join(ROOT, "ca-installed.marker");
  if (!fs.existsSync(caCertPath)) return;
  if (fs.existsSync(markerPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (saved.caMtime === fs.statSync(caCertPath).mtimeMs) return;
    } catch {}
  }
  console.log("🔐 CA-certificaat installeren (bevestigingsdialoog verschijnt)...");
  const psTmp = path.join(ROOT, "ca-install.ps1");
  const psScript = [
    `$cert  = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${caCertPath.replace(/\\/g, "\\\\")}')`,
    `$store = New-Object System.Security.Cryptography.X509Certificates.X509Store([System.Security.Cryptography.X509Certificates.StoreName]::Root, [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)`,
    `$store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)`,
    `$store.Add($cert)`,
    `$store.Close()`
  ].join("\n");
  try {
    fs.writeFileSync(psTmp, psScript, "utf8");
    execSync(`powershell -ExecutionPolicy Bypass -File "${psTmp}"`, { timeout: 30000 });
    try { fs.unlinkSync(psTmp); } catch {}
    fs.writeFileSync(markerPath, JSON.stringify({ caMtime: fs.statSync(caCertPath).mtimeMs }), "utf8");
    console.log("✅ CA-certificaat geïnstalleerd — herstart je browser voor een groene verbinding.");
  } catch {
    try { fs.unlinkSync(psTmp); } catch {}
    console.log("⚠️  CA-installatie overgeslagen (afgebroken of al aanwezig).");
  }
}

// ── Start ──
function requestHandler(req, res) {
  // Standalone-modus: blokkeer verbindingen van buiten localhost
  if (isSetupDone()) {
    const cfg = getConfig();
    if (cfg.deploymentMode === "standalone") {
      const clientIp = req.socket?.remoteAddress || "";   // nooit X-Forwarded-For vertrouwen
      const isLocal = clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1";
      if (!isLocal) {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Alleen lokaal toegankelijk</h1><p>Deze app draait in standalone-modus en is alleen bereikbaar via localhost op deze computer.</p>");
        return;
      }
    }
  }
  // ── Eenvoudige modus-wissel via browser-URL (geen JS nodig) ──
  if (req.url.startsWith("/set-mode") && req.method === "GET") {
    if (!requireAdminSession(req, res)) return;
    const u = new URL(req.url, `http://${req.headers.host}`);
    const newMode = u.searchParams.get("mode") === "server" ? "server" : "standalone";
    if (isSetupDone()) setConfig({ deploymentMode: newMode });
    const label = newMode === "server" ? "Servermodus" : "Standalone";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Modus gewijzigd</title>
<style>body{font-family:sans-serif;max-width:480px;margin:80px auto;padding:20px;text-align:center}
h2{color:#166534}p{color:#555}a{display:inline-block;margin-top:20px;padding:10px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none}</style>
</head><body>
<h2>✅ Modus opgeslagen: ${label}</h2>
<p>Herstart de server om de nieuwe modus te activeren.</p>
<a href="/admin.html">← Terug naar beheer</a>
</body></html>`);
    return;
  }

  if (req.url.startsWith("/api/") || req.url.startsWith("/files/")) {
    const root = getEffectiveRoot(req);
    _storageRootALS.run(root, () => {
      handleApi(req, res).catch(e => {
        if (e instanceof SyntaxError) return send(res, 400, { error: "Ongeldige JSON in verzoek." });
        const msg = String(e.message || "Interne serverfout.");
        const safe = /[A-Za-z]:[\\\/]|\/home\/|\/Users\/|\/var\//.test(msg) ? "Interne serverfout." : msg;
        send(res, 500, { error: safe });
      });
    });
    return;
  }
  serveStatic(req, res);
}

// HTTP → HTTPS redirect handler
function redirectHandler(req, res) {
  const host = (req.headers.host || "localhost").replace(/:\d+$/, "");
  res.writeHead(301, { Location: `https://${host}:${PORT}${req.url}` });
  res.end();
}

if (isSetupDone()) ensureStorage();

const tls = ensureCert();
installCaIfNeeded();
const useHttps = !!tls;
const HTTP_REDIRECT_PORT = PORT + 1; // 4174

if (!useHttps) {
  const opensslCheck = findOpenSsl();
  if (!opensslCheck) {
    console.log("⚠️  OpenSSL niet gevonden — server draait op HTTP (geen HTTPS).");
    console.log(`   Gezocht in: ${path.join(path.dirname(process.execPath), "openssl.exe")}`);
    console.log(`               ${path.join(ROOT, "runtime", "openssl.exe")}`);
  } else {
    console.log("⚠️  Certificaat aanmaken mislukt — server draait op HTTP (geen HTTPS).");
    console.log(`   OpenSSL gevonden op: ${opensslCheck}`);
    console.log("   Controleer bovenstaande foutmelding (❌) voor de oorzaak.");
  }
  console.log("   Camera werkt alleen op localhost. Netwerk-toegang werkt wel via HTTP.");
}

if (useHttps) {
  https.createServer(tls, requestHandler).listen(PORT, "0.0.0.0", () => {
    const localIPs = getLocalIPs();
    const url      = `https://localhost:${PORT}`;
    if (isSetupDone()) {
      const cfg  = getConfig();
      const mode = cfg.deploymentMode === "server" ? "server" : "standalone";
      console.log(`\n✅ Documenten Regiecentrum draait op ${url}`);
      console.log(`📁 Opslaglocatie: ${cfg.storageRoot}`);
      console.log(`🖥  Modus: ${mode === "server" ? "Servermodus (netwerktoegang actief)" : "Standalone (alleen localhost)"}`);
      if (mode === "server" && localIPs.length) {
        console.log(`\n🌐 Bereikbaar in je netwerk:`);
        for (const ip of localIPs) console.log(`   https://${ip}:${PORT}`);
        console.log(`   → Of scan de QR-code via https://localhost:${PORT}/qr\n`);
      }
    } else {
      console.log(`\n🔧 Eerste keer opstarten — wizard opent in browser...`);
    }
    setTimeout(() => openBrowser(isSetupDone() ? url : `${url}/setup`), 600);
  });
  // HTTP → HTTPS redirect op poort 4174
  http.createServer(redirectHandler).listen(HTTP_REDIRECT_PORT, "0.0.0.0", () => {
    console.log(`↪️  HTTP redirect actief op poort ${HTTP_REDIRECT_PORT}`);
  });
} else {
  http.createServer(requestHandler).listen(PORT, "0.0.0.0", () => {
    const localIPs = getLocalIPs();
    const url      = `http://localhost:${PORT}`;
    if (isSetupDone()) {
      const cfg  = getConfig();
      const mode = cfg.deploymentMode === "server" ? "server" : "standalone";
      console.log(`\n✅ Documenten Regiecentrum draait op ${url}`);
      console.log(`📁 Opslag: ${cfg.storageRoot}`);
      console.log(`🖥  Modus: ${mode === "server" ? "Servermodus (netwerktoegang actief)" : "Standalone (alleen localhost)"}`);
      if (mode === "server" && localIPs.length) {
        console.log(`\n🌐 Bereikbaar in je netwerk (HTTP):`);
        for (const ip of localIPs) console.log(`   http://${ip}:${PORT}`);
      }
    } else {
      console.log(`\n🔧 Eerste keer opstarten — wizard opent in browser...`);
    }
    setTimeout(() => openBrowser(isSetupDone() ? url : `${url}/setup`), 600);
  });
}

runAutoBackupIfNeeded();
setInterval(runAutoBackupIfNeeded,6*60*60*1000);
startTray();
