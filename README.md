# MemeRadar

Windows-Desktop-App (Electron) zum Finden, Filtern und – nach bestandenem Paper-Test – automatisierten Handeln von
Solana-Memecoins. Architektur, Strategie-Recherche, Risiken und Meilensteine: siehe [PLAN.md](PLAN.md).

> **Risikohinweis:** Memecoin-Handel ist extrem riskant. Studien zeigen, dass die große Mehrheit der Käufer Geld
> verliert. MemeRadar läuft standardmäßig im **PAPER-Modus** (simuliert). Es gibt keine Gewinnzusage. Nur Geld
> einsetzen, dessen Totalverlust verkraftbar ist.

## Stand

| Meilenstein | Status |
|---|---|
| M0 Plan + API-Check | ✅ |
| M1 Gerüst, Hauptwallet read-only, Guthaben (USD/EUR) | ✅ |
| M2 Datenfeed, Scanner, Filter, Score (Paper) | offen |
| M3 Charts, Live-Feed, Benachrichtigungen | offen |
| M4 Bot-Wallet + Ausführung | offen |
| M5 Analytics, Backtest, Turnier | offen |
| M6 Installer, Feinschliff | offen |

## Voraussetzungen

- Windows 10/11 (Entwicklung auch unter Linux/macOS möglich)
- Node.js **22.12 oder neuer** (LTS empfohlen) – https://nodejs.org
- Git

## Einrichtung (Entwicklung)

```bash
git clone https://github.com/clearweb00/memeradar.git
cd memeradar
npm ci
npm run dev
```

`npm ci` installiert exakt die Versionen aus `package-lock.json`. `npm run dev` baut Core und Shared-Paket und startet
die App mit Hot-Reload der Oberfläche.

## Keys & Dienste

Alle Keys werden **in der App** unter *Einstellungen → API-Keys & RPC* eingetragen. Sie werden mit Windows-DPAPI
(Electron `safeStorage`) verschlüsselt in `%APPDATA%\MemeRadar\secrets.json` gespeichert, nie angezeigt, nie
geloggt und nur an den jeweiligen Dienst gesendet.

| Dienst | Wofür | Woher | Pflicht? |
|---|---|---|---|
| Solana-RPC (z. B. Helius) | Salden, später Transaktionen | https://dashboard.helius.dev (Free-Plan reicht zum Start) | empfohlen – ohne eigenen RPC wird der öffentliche, stark limitierte RPC genutzt |
| Zweiter RPC (Failover) | Ausfallsicherheit | beliebiger Anbieter | empfohlen |
| Jupiter API-Key | Preise, Token-Daten, später Swaps | https://developers.jup.ag/portal | empfohlen (ohne Key: 30 statt 60 Anfragen/Min) |
| PumpPortal API-Key | Trade-Streams (ab M2) | https://pumpportal.fun | ab M2 |

## Sicherheit

- **Hauptwallet nur read-only:** Die App speichert ausschließlich die öffentliche Adresse. Wird eine Seed Phrase oder
  ein Private Key eingefügt, wird die Eingabe sofort gelöscht und abgelehnt – im UI und zusätzlich im Core.
- **Niemals** die Seed Phrase der Hauptwallet irgendwo eingeben. Für den Bot (ab M4) wird eine **separate** Wallet mit
  kleinem Budget verwendet.
- Der Bot-Core läuft als eigener Prozess und ist nur über `127.0.0.1` mit einem zufälligen Sitzungs-Token erreichbar
  (zusätzlich Host- und Origin-Prüfung). Er gibt nie Secrets zurück.
- Logs (`%APPDATA%\MemeRadar\logs\core.log`) werden automatisch von Keys, RPC-URL-Keys, Private Keys und
  Seed-Phrase-ähnlichen Texten bereinigt.
- Oberfläche gehärtet: Sandbox, Context Isolation, strikte CSP, keine Fremdinhalte, externe Links nur zu Solscan,
  DexScreener und RugCheck (im System-Browser).
- DPAPI schützt vor anderen Windows-Benutzern und gestohlenen Dateien, **nicht** vor Schadsoftware unter deinem
  Benutzerkonto. Halte Windows aktuell, und überweise Gewinne regelmäßig in die Hauptwallet.
- Abhängigkeiten sind exakt gepinnt (`.npmrc: save-exact`), Installation per `npm ci`, Prüfung per `npm audit`.

## Headless-Betrieb (z. B. später auf einem VPS)

```bash
npm run build
MEMERADAR_DATA_DIR=./data MEMERADAR_RPC_URL="https://…" MEMERADAR_JUPITER_API_KEY="jup_…" npm run core:headless
```

Der Core bindet nur an `127.0.0.1`; Zugriff von außen ausschließlich per SSH-Tunnel. Umgebungsvariablen sind für andere
Prozesse desselben Benutzers sichtbar – auf einem VPS einen eigenen Benutzer verwenden. Ein verschlüsselter Vault folgt
mit M4.

## Tests & Prüfungen

```bash
npm test             # Vitest: Unit-, Contract- und API-Tests (offline, mit aufgezeichneten Live-Antworten)
npm run typecheck    # TypeScript strict
npm run audit:prod   # npm audit der Laufzeit-Abhängigkeiten
```

Optionaler End-to-End-Test der echten Electron-App (benötigt `playwright`):

```bash
npm run build
node scripts/e2e-smoke.cjs
```

## Projektstruktur

```
packages/shared   Typen und Schemas der lokalen API, Adressprüfung
packages/core     Bot-Engine (headless): API, RPC-Failover, Wallet-Reader, Speicher (SQLite)
apps/desktop      Electron: Hauptprozess (Tray, Härtung, Secrets), Preload, React-Oberfläche
fixtures/api      Aufgezeichnete Live-Antworten der APIs (Contract-Tests)
scripts           E2E-Smoke-Test
```
