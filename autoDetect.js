"use strict";
const fs         = require("fs");
const path       = require("path");
const os         = require("os");
const { execSync } = require("child_process");

let pdfParse;
try { pdfParse = require("pdf-parse"); } catch { /* niet geïnstalleerd */ }

// ── JPEG extraheren uit PDF binary (scanner-PDFs zijn JPEG-plaatjes in PDF wrapper) ──

function extractJpegsFromPdf(buffer) {
  const SOI = Buffer.from([0xFF, 0xD8, 0xFF]); // JPEG Start Of Image
  const EOI = Buffer.from([0xFF, 0xD9]);        // JPEG End Of Image
  const images = [];
  let pos = 0;
  while (pos < buffer.length) {
    const start = buffer.indexOf(SOI, pos);
    if (start === -1) break;
    const end = buffer.indexOf(EOI, start + 3);
    if (end === -1) break;
    images.push(buffer.slice(start, end + 2));
    pos = end + 2;
  }
  return images;
}

// ── Windows ingebouwde OCR via PowerShell (geen installatie nodig op Windows 10/11) ──

const OCR_SCRIPT = path.join(__dirname, "ocr.ps1");

function windowsOcrImage(jpegBuffer) {
  const tmp = path.join(os.tmpdir(), `ocr-${Date.now()}.jpg`);
  fs.writeFileSync(tmp, jpegBuffer);
  try {
    const out = execSync(
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${OCR_SCRIPT}" -ImagePath "${tmp}"`,
      { timeout: 20000, encoding: "utf8" }
    );
    return out || "";
  } catch {
    return "";
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

async function extractPdfTextWithOcr(filePath) {
  // Stap 1: Probeer tekst direct uit de PDF te lezen (digitale PDFs)
  if (pdfParse) {
    try {
      const buf  = fs.readFileSync(filePath);
      const data = await pdfParse(buf, { max: 3 });
      if ((data.text || "").trim().length > 10) return data.text;
    } catch {}
  }

  // Stap 2: Geen tekst → scanned PDF → JPEG extraheren en Windows OCR uitvoeren
  if (process.platform === "win32") {
    try {
      const buf    = fs.readFileSync(filePath);
      const jpegs  = extractJpegsFromPdf(buf);
      if (jpegs.length) return windowsOcrImage(jpegs[0]);
    } catch {}
  }
  return "";
}

// Maand-namen → nummer
const NL_MONTHS = {
  januari:"01", februari:"02", maart:"03", april:"04", mei:"05", juni:"06",
  juli:"07", augustus:"08", september:"09", oktober:"10", november:"11", december:"12"
};

// Detectie-regels: elke regel heeft trefwoorden en de doelcategorie-naam
// Volgorde is belangrijk: specifieker eerst
const RULES = [
  { kw: ["loonstrook","loonspecificatie","salarisstrook","salarispecificatie"],     cat: "Lonen",                  hint: "Loonstrook"          },
  { kw: ["jaaropgave","jaaropgaaf","jaarlijkse opgave"],                            cat: "Jaaropgaven",            hint: "Jaaropgave"          },
  { kw: ["pensioenfonds","pensioenopgave","pensioenuitkering","pensioenoverzicht"],  cat: "Pensioen",               hint: "Pensioen"            },
  { kw: ["eigen risico","zorgverzekeringswet","zvw","zorgpremie","polisblad zorg","cz ","vgz","menzis","zilveren kruis","zorgverzekering"], cat: "Medisch", hint: "Zorgverzekering" },
  { kw: ["huisarts","apotheek","ziekenhuisrekening","bravis","medische nota"],       cat: "Medisch",                hint: "Medisch"             },
  { kw: ["polisblad","polisoverzicht","verzekeringsoverzicht","uw polis","verzekeringspolis","uw verzekering"], cat: "Verzekeringen", hint: "Polisblad" },
  { kw: ["energierapport","stroomverbruik","gasverbruik","energiefactuur","elektriciteitsverbruik","stroom & gas"], cat: "Energie", hint: "Energierapport" },
  { kw: ["aanslagbiljet","aangifte inkomstenbelasting","belastingdienst","belasting","waterschapsbelasting","gemeentelijke heffing","ozb"], cat: "Gemeente en belastingen", hint: "Belasting" },
  { kw: ["hypotheek","hypotheekakte","hypotheekopgave","hypotheekafschrift"],        cat: "Hypotheek",              hint: "Hypotheek"           },
  { kw: ["koopcontract","koopakte","leveringsakte"],                                 cat: "Koopcontract",           hint: "Koopcontract"        },
  { kw: ["vrijwaringsbewijs","tenaamstellingsverslag","kentekencard","rdw","apk-rapport","voertuig"], cat: "Auto", hint: "Auto"             },
  { kw: ["verklaring omtrent gedrag","vog ","identiteitsbewijs","rijbewijs","paspoort","diploma "], cat: "Belangrijke Documenten", hint: "Belangrijk document" },
  { kw: ["jaarrekening"],                                                            cat: "Financiële zaken",       hint: "Jaarrekening"        },
  { kw: ["factuur","invoice","nota ","rekening nr"],                                 cat: "Financiële zaken",       hint: "Factuur"             },
  { kw: ["abonnement","kpn","odido","t-mobile","ziggo","vodafone","tele2","xs4all"], cat: "Abonnementen",           hint: "Abonnement"          },
  { kw: ["lening","krediet","afbetalingsoverzicht"],                                 cat: "Lening",                 hint: "Lening"              },
  { kw: ["garantiebewijs","garantiekaart","garantie "],                              cat: "Garanties",              hint: "Garantiebewijs"      },
  { kw: ["onderhoud","reparatie","servicebon","servicerapport"],                     cat: "Onderhoud",              hint: "Onderhoudsbon"       },
];

// ── Tekst extractie (met OCR fallback) ───────────────────────────────────────

// ── Datum detectie ───────────────────────────────────────────────────────────

function detectDate(text) {
  // dd-mm-yyyy  of  dd/mm/yyyy
  const dmy = text.match(/\b(\d{1,2})[-\/](\d{1,2})[-\/](20\d{2})\b/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2,"0")}-${d.padStart(2,"0")}`;
  }
  // dd maandnaam yyyy
  const nlFull = text.match(/\b(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(20\d{2})\b/i);
  if (nlFull) {
    const [, d, mn, y] = nlFull;
    return `${y}-${NL_MONTHS[mn.toLowerCase()]}-${d.padStart(2,"0")}`;
  }
  // maandnaam yyyy  (bijv. "Periode: maart 2026")
  const nlMY = text.match(/\b(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(20\d{2})\b/i);
  if (nlMY) {
    const [, mn, y] = nlMY;
    return `${y}-${NL_MONTHS[mn.toLowerCase()]}-01`;
  }
  return "";
}

// ── Categorie & titel detectie ───────────────────────────────────────────────

function detectCategory(text, filename, categories) {
  const haystack = (text + " " + filename).toLowerCase();
  for (const rule of RULES) {
    for (const kw of rule.kw) {
      if (haystack.includes(kw)) {
        const cat = categories.find(c => c.name.toLowerCase() === rule.cat.toLowerCase());
        if (cat) return { categoryId: cat.id, hint: rule.hint };
      }
    }
  }
  return { categoryId: "", hint: "" };
}

function buildTitle(filename, hint) {
  if (hint) return hint;
  // Bestandsnaam opschonen: timestamp-prefix weg, koppeltekens → spaties
  return path.basename(filename, path.extname(filename))
    .replace(/^\d{13}-/, "")
    .replace(/[-_]+/g, " ")
    .trim();
}

// ── Bedrag detectie (voor bonnetjes) ────────────────────────────────────────

function detectAmount(text) {
  const lower = text.toLowerCase();

  // Zoek kandidaat-bedragen bij bekende sleutelwoorden (hoogste prioriteit eerst)
  const patterns = [
    /(?:te betalen|totaal te betalen|totaal bedrag|grand total|total amount)[^\d€]*[€$]?\s*(\d{1,6}[.,]\d{2})/i,
    /(?:totaal|total)\s*[:\-]?\s*[€$]?\s*(\d{1,6}[.,]\d{2})/i,
    /(?:subtotaal|subtotal)\s*[:\-]?\s*[€$]?\s*(\d{1,6}[.,]\d{2})/i,
    /(?:bedrag|amount|som)\s*[:\-]?\s*[€$]?\s*(\d{1,6}[.,]\d{2})/i,
    /[€$]\s*(\d{1,6}[.,]\d{2})/,                                    // Elk bedrag met €/$
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      // Normaliseer: komma als decimaal → punt
      const raw = m[1].replace(/\./g, "").replace(",", ".");
      const num = parseFloat(raw);
      if (!isNaN(num) && num > 0 && num < 100000) return num.toFixed(2);
    }
  }

  // Fallback: pak het grootste bedrag in de tekst (kan bonnetje-totaal zijn)
  const all = [...text.matchAll(/[€$]?\s*(\d{1,5}[.,]\d{2})/g)]
    .map(m => parseFloat(m[1].replace(/\./g, "").replace(",", ".")))
    .filter(n => n > 0 && n < 100000);
  if (all.length) return Math.max(...all).toFixed(2);

  return "";
}

// ── Omschrijving detectie (voor bonnetjes) ───────────────────────────────────

const RECEIPT_MERCHANTS = [
  "albert heijn","ah ","ah.nl","ah to go","jumbo","lidl","aldi","plus","dirk",
  "action","kruidvat","etos","hema","blokker","decathlon",
  "klus wijs","kluswijs","gamma","praxis","hornbach","karwei","formido","fixami",
  "ikea","mediamarkt","coolblue",
  "mcdonalds","mcdonald's","burger king","subway","kfc","starbucks","domino","pizza hut",
  "shell","bp","texaco","esso","tinq","nesteq","tango","avia",
  "ns ","ns-","arriva","connexxion","ret ","gvb ","htm ",
];

function detectMerchant(text, filename) {
  const lower = text.toLowerCase();
  for (const m of RECEIPT_MERCHANTS) {
    if (lower.includes(m)) {
      // Kapitaliseer eerste letter van elk woord
      return m.trim().replace(/\b\w/g, c => c.toUpperCase());
    }
  }
  // Fallback: eerste niet-lege regel die op een naam lijkt (2+ woorden, geen cijfers)
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 8)) {
    if (/^[A-Za-zÀ-ÿ]/.test(line) && line.length > 2 && line.length < 50 && !/^\d/.test(line)) {
      return line;
    }
  }
  // Uiteindelijke fallback: bestandsnaam opschonen
  return path.basename(filename, path.extname(filename))
    .replace(/^\d{13}-/, "")
    .replace(/[-_]+/g, " ")
    .trim();
}

// ── Hoofd-exports ─────────────────────────────────────────────────────────────

async function autoDetect(filePath, originalName, mimeType, categories) {
  const isPdf = (mimeType || "").includes("pdf") ||
                (originalName || "").toLowerCase().endsWith(".pdf");

  const text = isPdf ? await extractPdfTextWithOcr(filePath) : "";

  const { categoryId, hint } = detectCategory(text, originalName || "", categories);
  const documentDate          = detectDate(text);
  const title                 = buildTitle(originalName || "document", hint);

  return {
    title,
    categoryId,
    documentDate,
    detected: !!categoryId,
  };
}

async function autoDetectReceipt(filePath, originalName, mimeType) {
  const isPdf = (mimeType || "").includes("pdf") ||
                (originalName || "").toLowerCase().endsWith(".pdf");

  const text         = isPdf ? await extractPdfTextWithOcr(filePath) : "";
  const documentDate = detectDate(text);
  const bedrag       = detectAmount(text);
  const omschrijving = detectMerchant(text, originalName || "bonnetje");

  return {
    omschrijving,
    bedrag,
    documentDate,
    detected: !!(bedrag || documentDate),
  };
}

module.exports = { autoDetect, autoDetectReceipt };
