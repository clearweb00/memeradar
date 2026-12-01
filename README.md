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
| Design: Memecoin-Style, Balance-Grafiken | ✅ |
| M2 Datenfeed, Scanner, Filter, Score, Paper-Trading | ✅ |
| M3 Charts, Live-Feed, Benachrichtigungen | ✅ |
| M4 Bot-Wallet + Ausführung | ✅ (wartet auf Freigabe; LIVE durch Gate gesperrt) |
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
| PumpPortal API-Key | Token-Stream (Migrationen, Trades) | https://pumpportal.fun | empfohlen |
| Telegram-Bot-Token | Push-Nachrichten | @BotFather in Telegram | optional |

## Bot (Paper-Modus)

Im Dashboard **🚀 Start** drücken. Der Bot handelt ausschließlich im **PAPER-Modus** mit virtuellen Wallets
(10 SOL je Strategie). Was er tut:

1. **Discovery:** PumpPortal-Stream (Migrationen) und Jupiter „Trending 5 Min“ jede Minute (Fallback).
2. **Beobachtung:** Jupiter-Token-Daten (eindeutige Trader, Netto-Käufer, Holder, Organic Score, Creator-Historie)
   und DexScreener-Pooldaten alle 15 s.
3. **Filter & Score:** Authorities, Liquidität, Parabolik, Bundle-Graduation, Holder-Konzentration, Dev-/Insider-Anteil,
   Token-2022-Extensions, LP, RugCheck, Verkaufs-Test (echte Jupiter-Quotes) – Details pro Token auf der Seite
   **🔭 Scanner** (anklicken).
4. **RiskGuard** prüft jeden Kauf (Budget, Positionsgröße, max. Positionen/Exposure, Tagesverlust-Limit → Auto-Stopp,
   Cooldown, Datenalter, Price Impact). Verkäufe werden nie durch Budget-Limits blockiert.
5. **Paper-Fills** aus echten Jupiter-Quotes nach simulierter Latenz, inkl. Gebühren, Netzwerkkosten und simulierter
   Fehlschläge.
6. **Exits** alle 10 s: Stop-Loss, Take-Profit-Leiter, Trailing-Stop, Time-Stop, Notausstieg bei Liquiditätsabfall
   oder Datenausfall – auch bei pausiertem/gestopptem Bot.

Drei Strategien laufen parallel als **Turnier** (Basis, Konservativ, Trend); „Curve (Experiment)“ ist aus. Alle
Startwerte sind Hypothesen (siehe PLAN.md §3/§5).

## Charts, Live-Feed & Benachrichtigungen

- **Token-Detail** (Klick auf einen Token in Scanner, Positionen, Dashboard oder Live-Feed): Candlestick-Chart in SOL
  mit Kauf-/Verkaufsmarkern und den Linien Einstieg/Stop/TP1, Sicherheitschecks, Score-Aufschlüsselung,
  Top-Holder (ohne Pool) und alle Trades mit diesem Token.
- Kerzen: Historie von GeckoTerminal (öffentliche API, stark limitiert – wird gecacht und gedrosselt) plus eigene
  1-Minuten-Kerzen aus den Preisdaten, die der Bot ohnehin abruft.
- **Live-Feed**: „Bought $TOKEN – 0,1 SOL“ / „Sold $TOKEN – +35 %“ mit Zeit, Grund, Strategie und Solscan-Link, dazu
  System-Ereignisse (Start/Stopp, Tagesverlust-Stopp, Fehlerserien).
- **Benachrichtigungen** (Einstellungen → 🔔): native Windows-Toasts (Klick öffnet den Token) und optional Telegram.
  Telegram: Bot bei @BotFather anlegen, Token unter „API-Keys“ eintragen (verschlüsselt), Chat-ID eintragen,
  „Test senden“.

## Bot-Wallet & LIVE-Handel (🤖 Bot-Wallet)

- **Separate Bot-Wallet** in der App erstellen (empfohlen; Backup-Key wird einmalig angezeigt) oder den Private Key einer
  eigens angelegten Wallet importieren. Der Key der Hauptwallet wird erkannt und abgelehnt.
- **Verschlüsselung:** Passwort (scrypt + AES-256-GCM) **plus** Windows-DPAPI. Im Speicher liegt der Key nur als nicht
  exportierbarer Schlüssel; nach jedem Neustart ist die Wallet gesperrt.
- **Jede Transaktion** von Jupiter wird vor dem Signieren vom **TxInspector** geprüft (nur bekannte Programme, keine
  Transfers an Fremde, keine Token-Freigaben, Gebührenlimit) und gegen den aktuellen Chain-Zustand **simuliert**
  (maximaler SOL-Abfluss, Mindestmenge Token). Abgelehnte Transaktionen werden nie signiert.
- **Auszahlungen** nur an die hinterlegte Hauptwallet (Whitelist), mit Passwort und Bestätigung; Änderungen der
  Whitelist werden erst nach 24 Stunden aktiv.
- **🧪 Ausführungstest:** tauscht 0,01 SOL in USDC und zurück – prüft den kompletten LIVE-Pfad mit Minimalbetrag.
- **LIVE-Modus** ist gesperrt, bis eine Strategie das Gate besteht (≥ 100 Paper-Trades, positive Expectancy nach
  Kosten, begrenzter Drawdown). Danach gelten **Mini-Limits**: 0,02 SOL pro Trade, max. 0,5 SOL gleichzeitig im Markt.
  LIVE muss nach jedem Neustart erneut mit Passwort und Bestätigung eingeschaltet werden.
- **🛑 Not-Aus** (Dashboard): stoppt sofort, schaltet auf PAPER, widerruft alle Freigaben, optional werden alle
  Positionen verkauft.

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
