====================================================
  Documenten Regiecentrum  —  Versie 3.5.0
  Persoonlijk document- en financiebeheer
====================================================

Welkom! Dit programma helpt je om thuis orde te
houden in je administratie. Documenten, financiën,
deadlines en belastingoverzichten — alles op één
plek, lokaal op jouw computer of eigen server.
Er verlaat niets je huis tenzij jij dat wilt.

====================================================
  INHOUDSOPGAVE
====================================================
  1. Opstarten
  2. Eerste keer instellen
  3. Dagelijks gebruik
  4. Wat kun je allemaal?
  5. Twee gebruiksstanden
  6. Back-up
  7. Problemen oplossen
  8. Systeemvereisten
  9. Donatie
 10. Contact

====================================================
  1. OPSTARTEN
====================================================

Dubbelklik op:
  DocumentenRegiecentrum.vbs
  → Start stil op de achtergrond via het systeemvak.
    Je browser opent automatisch.

Of gebruik:
  DocumentenRegiecentrum_console.bat
  → Zelfde, maar met zichtbaar consolevenster.
    Handig als er iets misgaat.

De app is bereikbaar op:
  https://localhost:4173

CERTIFICAATWAARSCHUWING
  Bij het eerste bezoek toont je browser mogelijk
  een waarschuwing over het certificaat. Dit is
  normaal — de app gebruikt een lokaal certificaat.
  Klik op "Geavanceerd" → "Toch doorgaan naar
  localhost" (of vergelijkbaar in jouw browser).
  Je hoeft dit maar één keer te doen.

AFSLUITEN
  Klik rechts op het icoontje in het systeemvak
  en kies "Afsluiten".

====================================================
  2. EERSTE KEER INSTELLEN
====================================================

Bij de eerste start verschijnt een wizard:

  Stap 1 — Gebruiksstand kiezen
    Standalone : alleen voor jezelf, op deze pc.
    Servermodus: voor meerdere gebruikers, via
                 je thuisnetwerk of NAS.

  Stap 2 — Opslagmap kiezen
    Kies waar documenten en gegevens worden
    bewaard. Je kunt een bestaande map gebruiken
    of een nieuwe aanmaken.

  Stap 3 — Pincode instellen (aanbevolen)
    Stel een pincode in voor het beheerpaneel.
    Zonder pincode is het beheer voor iedereen
    op de computer toegankelijk.

Na de wizard start de app direct op.

====================================================
  3. DAGELIJKS GEBRUIK
====================================================

  • Dubbelklik op DocumentenRegiecentrum.vbs
  • Je browser opent automatisch op de app
  • Sla de pagina op als bladwijzer voor snelle
    toegang: https://localhost:4173

TIP: De app draait in je systeemvak. Je hoeft hem
niet elke dag opnieuw te starten als je hem actief
laat staan.

====================================================
  4. WAT KUN JE ALLEMAAL?
====================================================

DOCUMENTEN
  • Documenten uploaden, categoriseren en zoeken
  • Verloopdata bijhouden met herinneringen
  • OCR: tekst herkennen in gescande documenten
    en digitale PDF's (doorzoekbaar maken)
  • Automatisch categoriseren via "Leer van
    bestaande" (AI-suggesties op basis van jouw
    eigen categorisatiepatroon)

FINANCIËN
  • Inkomsten en uitgaven bijhouden
  • Categorieën met budgetten en kleurcodering
  • Status per transactie (bijv. "Werkgever",
    "Belastingdienst", "ING")
  • Terugkerende transacties automatisch aanmaken
  • IBAN-koppeling en rekeningenbeheer
  • Bankimport via MT940-bestanden
  • Bonnetjes en bijlagen koppelen aan transacties
  • Automatisch categoriseren via "Leer van
    bestaande"

INZICHTEN
  • Grafisch overzicht van inkomsten en uitgaven
  • Per maand, kwartaal of jaar
  • Budgetbewaking per categorie

DEADLINES
  • Verloopdata van documenten bewaken
  • Overzicht van wat binnenkort verloopt

BELASTING
  • Jaaroverzicht voor de belastingaangifte
  • Koppeling met documenten (jaaropgave etc.)

BEHEER (Admin)
  • Gebruikersbeheer met rechten per onderdeel
  • Categorieën en statussen instellen
  • Back-up beheren (lokaal, ZIP en cloud)
  • OCR bulk-verwerking
  • Systeeminstellingen

====================================================
  5. TWEE GEBRUIKSSTANDEN
====================================================

STANDALONE (standaard, voor thuisgebruik)
  • Alleen bereikbaar op deze computer
  • Adres: https://localhost:4173
  • Pincode is optioneel maar aanbevolen
  • Eén gebruiker of meerdere via gebruikersbeheer

SERVERMODUS (voor netwerk/NAS)
  • Bereikbaar voor alle apparaten op je netwerk
  • Adres: https://<ip-van-de-server>:4173
  • Pincode is verplicht
  • Meerdere gebruikers met eigen rechten

====================================================
  6. BACK-UP
====================================================

Ga naar het beheerpaneel → "Back-up" voor:

  Lokale back-up
    Dagelijkse automatische CSV-export van je
    financiën en documentgegevens.

  Volledige ZIP-back-up
    Exporteert alles: documenten én metadata.
    Bewaar dit bestand op een externe schijf of
    een andere locatie.

  Cloud-back-up
    Automatisch uploaden naar Google Drive,
    OneDrive, Dropbox of een WebDAV-server.

TIP: Maak regelmatig een volledige ZIP-back-up.
Doe dit zeker vóór een update van het programma.

====================================================
  7. PROBLEMEN OPLOSSEN
====================================================

App start niet
  → Gebruik DocumentenRegiecentrum_console.bat
    om de foutmelding te zien.
  → Controleer of poort 4173 vrij is.
  → Start de app opnieuw via het systeemvak.

Pincode vergeten
  → Open de opslagmap (zie Beheer → Instellingen
    voor het exacte pad).
  → Open "config.json" met Kladblok.
  → Verwijder de regel met "adminPinHash".
  → Sla op en herstart de app.
  → Je kunt daarna een nieuwe pincode instellen.

Poort 4173 is bezet
  → Stel een andere poort in via de omgevings-
    variabele PORT (bijv. PORT=4174).

Certificaatwaarschuwing blijft terugkomen
  → Installeer het lokale certificaat eenmalig
    in je browser via Beheer → Certificaat.
    Of gebruik start-documenten-server.cmd met
    de optie --generate-cert.

Documenten zijn na een update verdwenen
  → Ze staan nog in je opslagmap.
    Controleer het pad via Beheer → Instellingen.

====================================================
  8. SYSTEEMVEREISTEN
====================================================

  • Windows 10 of nieuwer (64-bit)
  • Minimaal 200 MB vrije schijfruimte
    (+ ruimte voor je documenten)
  • Een moderne browser (Chrome, Edge, Firefox)
  • Geen internetverbinding nodig

Voor OCR op afbeeldingen:
  • Tesseract OCR (installatie: zie Beheer → OCR)

====================================================
  9. DONATIE
====================================================

Documenten Regiecentrum is gratis en wordt
ontwikkeld in vrije tijd. Als het programma
je helpt en je het de moeite waard vindt,
is een kleine donatie altijd welkom!

  → Klik op de donatieknop onderin de app
  → Of ga rechtstreeks naar:
     https://www.paypal.com/paypalme/monoego

Elke bijdrage — groot of klein — helpt om de
app verder te verbeteren. Hartelijk dank!

====================================================
 10. CONTACT
====================================================

Vragen, suggesties of een bug gevonden?

  E-mail: monoego@gmail.com

Vermeld bij voorkeur je versienummer (3.5.0)
en een korte omschrijving van het probleem.

====================================================
  © MoNo_eGo — Documenten Regiecentrum
  Versie 3.5.0
====================================================
