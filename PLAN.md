# MemeRadar – PLAN.md (Meilenstein M0)

Stand: 01.12.2026 · Status: **M0–M3 freigegeben · M4 fertig, wartet auf Freigabe**

> **Wichtig vorab:** Diese App automatisiert hochriskanten Handel. Die
> Recherche unten zeigt: Die große Mehrheit der Memecoin-Käufer verliert Geld,
> und in einer aktuellen Studie war keine von 416 getesteten Filter- und
> Exit-Varianten signifikant profitabel. MemeRadar ist darum zuerst ein
> **Messinstrument**. LIVE-Handel wird erst freigeschaltet, wenn die eigenen
> Paper-Daten statistisch belastbar einen positiven Erwartungswert nach Kosten
> zeigen. Es gibt keine Gewinnzusage.

---

## 1. Ziele und Grundsätze

| # | Grundsatz | Umsetzung |
|---|---|---|
| G1 | Sicherheit vor Funktion | Der Bot-Key wird nur lokal signiert und verschlüsselt abgelegt. Jede Transaktion läuft durch RiskGuard **und** TxInspector. |
| G2 | PAPER ist Standard | LIVE nur mit Opt-in, Passwort, Bestätigungsdialog und erfülltem Freigabe-Gate (§5.7). |
| G3 | UI ist nur Client | Der Core läuft headless mit lokaler API. Die UI hält keine Geschäftslogik. Der Core kann später auf einen VPS ziehen. |
| G4 | Austauschbare Datenquellen | Adapter-Interfaces für Discovery, Marktdaten, Sicherheitsdaten und Ausführung |
| G5 | Kosten zuerst | Billige lokale Filter laufen vor teuren API-Calls. Ein Rate-Limit-Budget gilt pro Anbieter. |
| G6 | Messen statt glauben | Jeder Trade wird mit Features gespeichert. Das Turnier läuft mit Out-of-Sample-Prüfung. Vorschläge werden nur angezeigt, nie automatisch angewendet. |
| G7 | Keine Manipulation | Kein Wash-Trading, kein Sandwiching, keine koordinierten Pumps. Das ist im Code nicht vorgesehen und wird nicht gebaut. |

---

## 2. API-Check (Stand 01.12.2026)

**Methodik:**

- Die Doku-Seiten von Jupiter (OpenAPI-Spezifikation), PumpPortal, DexScreener
  und RugCheck (Swagger) habe ich am 01.12.2026 **direkt geladen und
  ausgewertet**.
- Mit echten Abrufen bestätigt: Jupiter `/order`, DexScreener `/tokens/v1`,
  RugCheck Summary und Full Report, GeckoTerminal Trending. Diese Antworten
  dienen ab M2 als Fixtures für die Contract-Tests.
- Helius konnte ich ohne API-Key nicht testen. Die Pump.fun-Gebühren stehen
  nicht in einer offiziellen Doku. Beides bleibt **⚠**.
- Jeder Adapter bekommt einen **Contract-Test** (zod-Schema gegen eine echte
  Antwort) und einen **Health-Check beim Start**. Weicht eine API ab, geht der
  Adapter auf „degradiert“, und die Strategie kauft über diese Quelle nicht mehr.

### 2.1 Jupiter – Swap API V2 (Ausführung für Tokens, die auf einer DEX gelistet sind)

- **Base-URL:** `https://api.jup.ag/swap/v2`. Swap V2 **fasst Ultra und Metis
  (v1 `/quote` + `/swap`) zusammen.** Neue Integrationen sollen V2 nutzen. Wir
  nutzen weder Ultra noch v1.
- **Flow A (empfohlen):** `GET /order` liefert ein Quote und eine fertig
  gebaute Transaktion. Wir signieren lokal und schicken sie per `POST /execute`
  ab. Jupiter übernimmt das Landing.
  - **`/order`-Parameter (OpenAPI, bestätigt):**
    - Pflicht: `inputMint`, `outputMint`, `amount`, `taker`
    - optional: `receiver`, `swapMode` (nur `ExactIn`), `slippageBps` (0–10000),
      `referralAccount`/`referralFee`, `payer`, `priorityFeeLamports`,
      `jitoTipLamports`, `broadcastFeeType` (`maxCap`|`exactFee`),
      `excludeRouters` (`metis`, `jupiterz`, `dflow`, `okx`), `excludeDexes`,
      `maxSupportedTransactionVersion` (`0` Standard, `1`)
    - **Ohne `slippageBps`** schätzt Jupiter die Slippage selbst (RTSE).
      **Wir setzen trotzdem eine feste Obergrenze.** Optionale Parameter
      schalten in den Modus „manual“ und können das Routing einschränken. Die
      Routing-Matrix prüfe ich in M4.
  - **Ohne `taker`** liefert `/order` nur ein Quote (`transaction = null`, live
    bestätigt). Darauf bauen der **Exit-/Honeypot-Test** und die Paper-Fills auf.
  - **Antwortfelder (bestätigt):**
    - Mengen und Route: `requestId`, `transaction`, `inAmount`, `outAmount`,
      `otherAmountThreshold` (Mindest-Output), `router`, `mode`, `swapType`
      (`aggregator`/RFQ), `routePlan`, `lastValidBlockHeight`, `expireAt`
    - Gebühren: `feeBps`, `platformFee{feeBps,feeMint}`,
      `prioritizationFeeLamports`, `rentFeeLamports`
    - Fehler: `errorCode`, `errorMessage`
    - **`priceImpact` ist in Prozentpunkten angegeben (−0,1 = −0,1 %).
      `priceImpactPct` ist deprecated.**
  - **Jupiter-Plattformgebühr:** 10 bps allgemein, **50 bps für Tokens, die
    jünger als 24 h sind** (betrifft fast alle unsere Trades!), 2 bps für
    SOL–Stable.
  - **`/execute`:**
    - Body: `signedTransaction` (base64), `requestId`, optional
      `lastValidBlockHeight`
    - Antwort: `status` (`Success`|`Failed`), `signature`, `slot`, `code`,
      `error`, `totalInputAmount`, `totalOutputAmount`, `inputAmountResult`,
      `outputAmountResult`, `swapEvents`
    - Fehlercodes: `-1` (Order abgelaufen), `-1000…-1005` (Aggregator, z. B.
      `-1005` Blockhash abgelaufen), `-2000…-2004` (RFQ)
  - **RFQ-Routen (JupiterZ)** brauchen eine zweite Signatur des Market Makers.
    Wir signieren nur teilweise (`partiallySignTransaction`), und der
    TxInspector muss diesen zusätzlichen Signer zulassen.
  - V1-Transaktionen setzen `@solana/kit` ≥ 8 voraus (wir nutzen 8.6.0).
- **Flow B:** `/build` + eigenes Senden. Den Weg halten wir für später offen.
- **Auth:** Header `x-api-key`. Den Key gibt es unter developers.jup.ag/portal.
- **Rate Limits (bestätigt, 60-s-Sliding-Window, pro Organisation):**

  | Plan | RPS | pro Minute |
  |---|---|---|
  | Keyless | 0,5 | 30 |
  | Free | 1 | 60 |
  | Developer | 10 | 600 |
  | Launch | 50 | 3.000 |
  | Pro | 150 | 9.000 |

  - `/execute` hat einen **eigenen Bucket** (Free: 50 RPS). Ausführungen
    blockieren also keine Quotes.
  - Header: `x-ratelimit-remaining`, `x-ratelimit-current`,
    `x-ratelimit-reset` (Unix-Sekunden). Der Limiter des Core wertet sie aus.
- **Konsequenz:** Ein zentraler Token-Bucket teilt 1 RPS nach Priorität:
  **Exit-Order > Kauf-Order > Exit-Test-Quote > Paper-Quote**. Ein Kauf-Quote gibt
  es nur für Kandidaten, die alle billigen Filter bestanden haben.

### 2.2 PumpPortal (Discovery-Stream und Bonding-Curve-Ausführung)

- **Daten-WebSocket (bestätigt):** `wss://pumpportal.fun/api/data?api-key=<key>`
  - `subscribeNewToken` und `subscribeMigration` (Bonding Curve → AMM) sind **kostenlos**.
  - `subscribeTokenTrade` und `subscribeAccountTrade` (Feld `keys: [...]`)
    **brauchen seit 01.05.2026 einen PumpPortal-API-Key** mit verknüpfter
    Wallet. Die Wallet muss **mindestens 0,02 SOL** enthalten. Kosten: **0,01 SOL
    pro 10.000 Nachrichten**.
  - Abmelden: `unsubscribeNewToken`, `unsubscribeTokenTrade`,
    `unsubscribeAccountTrade`. Für Migrationen ist kein Unsubscribe
    dokumentiert.
  - **Nur EINE WebSocket-Verbindung.** Wer viele Verbindungen öffnet, wird
    gesperrt. Sperren laufen nach 1 h ab. Der Stream ist nur live, ohne Historie.
- **Local Transaction API (bestätigt):** `POST https://pumpportal.fun/api/trade-local`
  - Body: `publicKey`, `action` (`buy`/`sell`), `mint`, `amount` (bei Sells
    auch `"100%"`), `denominatedInSol` (`"true"`/`"false"`), `slippage` (%),
    `priorityFee` (SOL)
  - `pool` (optional): `pump` (Standard), `raydium`, `pump-amm`, `launchlab`,
    `raydium-cpmm`, `bonk`, `auto`
  - Die Antwort ist eine serialisierte `VersionedTransaction` (Binärdaten). Wir
    signieren sie **lokal** und senden selbst.
  - **Gebühr: 0,5 % pro Trade** (Local), 1 % (Lightning, nutzen wir nicht).
    Berechnet wird vor Slippage, ohne Pump.fun- und Netzwerkgebühren.
- **Routing-Entscheidung:** Für Tokens unter 24 h kosten Jupiter (50 bps) und
  PumpPortal Local (50 bps) gleich viel. **Jupiter bleibt primär**, weil das
  Landing gemanagt wird und das Routing besser ist. PumpPortal mit
  `pool: pump-amm` dient als Fallback. Für Bonding-Curve-Tokens (nur
  Paper-Strategie) ist PumpPortal mit `pool: pump` der einzige Weg.
- **Konsequenz:**
  - PumpPortal dient vor allem der **Discovery**: Neue Tokens und Migrationen
    sind gratis.
  - Trade-Streams abonnieren wir **nur für Kandidaten im Beobachtungsfenster**
    und kündigen danach. So bleiben die Kosten im Bereich von Tausendstel-SOL
    pro Tag.
  - Ohne PumpPortal-Key fallen wir auf RPC-`logsSubscribe` für einzelne Konten
    und DexScreener-Polling zurück.

### 2.3 Pump.fun / PumpSwap (Protokoll-Fakten für das Kostenmodell)

- **Bonding Curve:** ⚠ meist **1,25 % pro Trade** (0,95 % Protokoll, 0,30 %
  Creator). Ältere Quellen nennen 1 %.
- **Graduation:** ⚠ ca. 85 SOL in der Curve. Über den Admin-Key ist das
  änderbar. Bei der Migration fallen 0,015 SOL an. Ziel-AMM ist **PumpSwap**
  (seit 20.03.2025).
- **PumpSwap-Fees:** gestaffelt nach Market Cap. Die Quellen widersprechen sich.
- **Konsequenz:** Wir codieren **keine Gebühren hart**. Effektive Kosten
  ermitteln wir aus Quote-Ergebnis gegen Mid-Preis bzw. aus den Pool-Reserven
  und protokollieren sie pro Trade. Der Pump-Adapter liest die Curve-Parameter
  aus den Stream-Daten (`vSolInBondingCurve`, `vTokensInBondingCurve`) und
  nicht aus Konstanten.
- **Direkt über das Pump-Programm** handeln (spart die 0,5 % PumpPortal-Gebühr)
  ist eine **spätere Option**. Das Programm wird regelmäßig aktualisiert, und
  der Pflegeaufwand für Instruktionslayouts ist hoch. Frühestens nach M5 und
  nur, wenn Bonding-Curve-Strategien im Turnier überzeugen.

### 2.4 RPC-Provider: Helius (plus Fallback)

- **Free-Plan:** 0 $, 1 Mio. Credits/Monat, 10 RPS, **nur Standard-WebSockets**.
  Enhanced WebSockets erfordern einen Paid-Plan. **LaserStream gRPC für Mainnet
  gibt es nur ab Business/Professional.**
- **WebSocket-Traffic wird seit 01.05.2026 abgerechnet:** 2 Credits pro 0,1 MB.
  Breite `logsSubscribe`-Streams über das ganze Pump-Programm würden das
  Kontingent schnell aufbrauchen.
- **Sender** (Transaktions-Landing) ist in allen Plänen enthalten und kostet
  keine Credits. **Tip und Priority Fee sind Pflicht.** `?swqos_only=true` →
  Mindest-Tip 0,000005 SOL, sonst 0,001 SOL. `mev-protect=true` meidet
  Validatoren, die mit Sandwiching in Verbindung stehen.
- **Priority Fee:** `getPriorityFeeEstimate` mit den Account-Keys der Tx und
  `{ recommended: true }`.
- **Konsequenz (Abweichung vom Prompt):**
  - **Kein gRPC** zum Start: zu teuer, und für Einstiege nach 1–15 Min
    Beobachtung nicht nötig.
  - Discovery läuft über PumpPortal. RPC-WebSockets nutzen wir nur gezielt
    (eigene Wallet, offene Positionen, Kandidaten).
  - Sender mit `swqos_only` + `mev-protect` brauchen wir nur für
    PumpPortal-Transaktionen. Jupiter-`/execute` landet selbst.
  - **RPC-Failover:** Liste von Endpunkten (Helius + zweiter
    Anbieter/Nutzer-RPC) mit Health-Score und Circuit-Breaker.

### 2.5 DexScreener (Marktdaten-Snapshots)

- Kein Key nötig. **300 Req/min** für `/latest/dex/pairs`, `/latest/dex/search`,
  `/token-pairs/v1` und `/tokens/v1`. **60 Req/min** für Profile, Boosts,
  Community-Takeovers, Ads, Orders und Metas. Alles bestätigt.
- **Keine OHLCV-Kerzen, kein WebSocket.**
- Nutzung: Snapshot-Polling von Kandidaten und offenen Positionen über
  **`/tokens/v1/solana/{adressen}` (bis 30 Adressen pro Call, bestätigt)**.
  Felder: `txns.{m5,h1,h6,h24}.{buys,sells}`, `volume`, `priceChange`,
  `liquidity{usd,base,quote}`, `priceNative`, `priceUsd`, `fdv`, `marketCap`,
  `pairCreatedAt`, `dexId`, `labels`.

### 2.6 GeckoTerminal / CoinGecko Onchain (Kerzen-Historie)

- Pool-OHLCV über `/networks/solana/pools/{pool}/ohlcv/{timeframe}` mit
  `aggregate` und `limit`. Die Antwort enthält `ohlcv_list` mit
  `[ts,o,h,l,c,v]`.
- Neu: Launchpad-Daten (Pump.fun) und Auflösung im Sekundenbereich (⚠
  vermutlich nur in Paid-Plänen).
- ⚠ Der öffentliche Endpunkt (`api.geckoterminal.com/api/v2`) funktioniert,
  sendet aber **keine Rate-Limit-Header**. Wir drosseln konservativ auf 1 Call
  pro 3 s und reagieren auf 429 mit Backoff.
- **Konsequenz:** Die Live-Kerzen baut der Core **selbst** aus dem
  Trade-Stream bzw. aus den Preis-Snapshots. GeckoTerminal liefert nur die
  Historie beim Öffnen eines Charts.

### 2.7 Birdeye (optional)

- Free-Tier: ca. 30.000 Compute Units/Monat bei 1 RPS (≈ 375 OHLCV-Calls/Monat).
  WebSocket erst ab ~250 $/Monat.
- **Konsequenz:** Birdeye ist nur ein optionaler Adapter, falls der Nutzer
  einen bezahlten Key einträgt. Für den Scanner reicht das Free-Tier nicht.

### 2.8 RugCheck (Sicherheitsdaten)

- Endpunkte (Swagger, bestätigt), lesend ohne Key:
  - `GET https://api.rugcheck.xyz/v1/tokens/{mint}/report/summary`
  - `GET …/report` (voll)
  - `GET …/insiders/networks`
  - `GET /v1/stats/rugs/stream`: **SSE-Stream mit Live-Rug-Events.** Damit
    füttern wir die Creator-Blacklist automatisch.
  - Bulk-Endpunkte und LP-Locker-Details erfordern Auth. Die brauchen wir nicht.
  - Rate-Limit-Header gibt es keine → Cache pro Mint plus Drosselung.
- **Summary-Felder (live bestätigt):**
  - `score` (roh, nach oben offen)
  - `score_normalised` (0–100, **höher = riskanter**)
  - `risks[]{name,value,description,score,level}`
  - `lpLockedPct`, `tokenProgram`, `tokenType`
- **Full-Report-Felder (live bestätigt):**
  - Authorities und Programm: `mintAuthority`, `freezeAuthority`,
    `token_extensions`, `transferFee`
  - Creator: `creator`, `creatorBalance`
  - Holder: `topHolders[]{address,owner,pct,insider}`, `totalHolders`
  - Insider: `graphInsidersDetected`, `insiderNetworks`
  - Märkte: `markets[].lp.lpLockedPct`, `totalMarketLiquidity`
  - Herkunft und Status: `launchpad`, `deployPlatform`, `rugged`
- **Konsequenz:** RugCheck ist **ein Signal unter mehreren**, nie das einzige.
  Das Schema validieren wir tolerant (unbekannte Felder ignorieren, fehlende →
  „unbekannt“ = konservativ ablehnen). Eigene On-Chain-Checks (§5.2) sind
  maßgeblich.

### 2.9 Bibliotheken (npm, geprüft am 01.12.2026, werden exakt gepinnt)

| Paket | Version | Anmerkung |
|---|---|---|
| electron | 45.5.0 | 46 ist im Alpha. **Die synchrone safeStorage-API ist deprecated und fällt in 46 weg** → wir nutzen nur `encryptStringAsync`/`decryptStringAsync`. |
| @solana/kit | 8.6.0 | web3.js v3 ist ein Kit-basierter Rebuild → wir nutzen Kit direkt. |
| @solana-program/token | 0.18.0 | ATA, Token-Konten schließen (Rent zurückholen) |
| @solana-program/compute-budget | 0.20.0 | Priority Fee / CU-Limit für eigene Transaktionen |
| ~~better-sqlite3~~ → **`node:sqlite`** | eingebaut | **Abweichung (M1):** Electron 45.5 bringt Node 24.22 mit, dort ist `node:sqlite` enthalten (geprüft). Kein natives npm-Modul, also kein ABI-Rebuild zwischen Node (Tests/VPS) und Electron, und eine Abhängigkeit weniger. Zugriff läuft über die Klasse `Db`, ein Wechsel zurück wäre lokal begrenzt. |
| lightweight-charts | 5.3.0 | v5-API: Marker über `createSeriesMarkers` |
| react / react-dom | 19.3.1 | |
| vite | 8.4.0 | |
| electron-vite | 6.0.0 | nur Dev-Abhängigkeit |
| vitest | 5.1.2 | |
| electron-builder | 26.18.0 | NSIS |
| typescript | 7.0.2 | ⚠ Kompatibilität des nativen TS-7-Compilers mit der Toolchain prüfe ich in M1. Sonst pinne ich die letzte 6.x. |
| ws | 8.23.1 | WebSocket-Client (PumpPortal) und -Server (lokale API) |
| zod | 4.6.7 | Schema-Validierung aller externen Antworten und der API |

**Bewusst NICHT verwendet (weniger Supply-Chain-Fläche):**

- Fastify/Express: Die lokale API läuft über `node:http` + `ws`.
- pino/winston: eigener kleiner JSON-Logger mit Redaction.
- axios: natives `fetch`.
- Telegram-SDK: direkter HTTPS-Call an die Bot-API.
- Toast-Libraries: Electron `Notification` (native Windows-Toasts, mit
  AppUserModelID).

---

## 3. Strategie-Recherche: Was die Daten sagen

| Befund | Quelle | Konsequenz für MemeRadar |
|---|---|---|
| Nur ~1 von 58 Pump.fun-Tokens graduiert, 79 % sind nach Tag 1 tot | Bitquery, Jumpbit | Der Universe-Fokus verschiebt sich auf **post-Migration**. Bonding-Curve-Käufe gibt es nur als experimentelle Paper-Strategie. |
| 74 % von ~2,9 Mio. Memecoin-Käufern hatten nach 2 Wochen weniger SOL (nach Gebühren). Eine andere Studie: nur 6,25 % profitabel über 90 Tage. | Bitquery (Okt. 2026), Mitrade | Strenges LIVE-Gate. Kosten werden in jedem Ziel eingerechnet. Ein kleines Budget ist eingeplant. |
| **416 Varianten** (Filter, Verzögerungen, TP/SL-Raster, Trailing-Stops) auf 91.657 neuen Pools: **keine signifikant profitabel**. Die beste In-Sample-Variante verlor out-of-sample 81 %. TP +100 % / SL −35 % ergab im Mittel −10,8 %. | Arrow Algo (Okt. 2026) | **Exit-Tuning allein schafft keine Edge.** Eine Edge kann nur aus **Selektion** kommen. Überanpassung ist das Hauptrisiko → Walk-Forward, eingefrorene Parameter, Korrektur für Mehrfachtests (§5.7). |
| High-Risk-Launches: **kürzere Launch-Phase, weniger Käufer, die ersten 10/20 Käufer halten 17/19 Prozentpunkte mehr Supply**, oft Bundles. Ein Modell mit 122 Features senkte die Verluste um 56 %. | MemeTrans/MELT, arXiv 2602.13480 | Neue Features und Filter: Dauer bis Graduation, eindeutige Käufer in der Curve-Phase, **Supply-Anteil der ersten 10/20 Käufer**, Bundle-Anteil. **Schnelle Graduation mit wenig Käufern ist ein Warnsignal, kein Kaufsignal.** |
| Wash-Trading ist billig (~250–1.000 $/Tag für 100.000 $ Fake-Volumen). Ein einzelnes Wallet machte 22,7 % des Raydium-CLMM-Volumens. | Bitquery, MadeOnSol | Volumen und Buy/Sell-Ratio sind **manipulierbar** → Gewichtung zugunsten von **eindeutigen, „echten“ Wallets** (Wallet-Alter, Funding-Quelle, Größenmuster). Neues Feature „organischer Volumenanteil“. |
| Nur **26 %** von 752,5 Mio. $ untersuchten Wallet-Gewinnen bestanden die Prüfung auf normales Markt-Trading. Der Rest stammt eher aus Insider-Effekten. | Bitquery | Smart Money bekommt **geringes Gewicht** und ist nie alleiniger Auslöser. Die Watchlist wird nur aus Wallets gebildet, deren Track Record **wir selbst** on-chain gemessen haben. |
| Snipe-Käufe im selben Block waren zu 87 % profitabel. | Pine Analytics | Bestätigt: **nicht in Block 0 konkurrieren.** Ein hoher Sniper-Anteil ist ein Risiko (die Sniper verkaufen an uns). Er wird Hard-Filter. |
| 500 als manipuliert markierte Tokens: 80 % kollabierten, im Median 20 Min nach Erkennung. | LaunchWatch (via Analytics Insight) | Knapper **Time-Stop**. Notausstieg bei Liquiditätsabfall. Kein „Aussitzen“. |
| Die Graduationsrate schwankt mit Plattformänderungen stark (0,26 % bis deutlich höher nach den BOOST-Änderungen im Juli 2026). | DEXTools, The Block | **Regime-Filter:** Der Bot misst rollierend die eigene Paper-Expectancy und die Marktaktivität und drosselt oder pausiert automatisch bei negativem Regime. |

### 3.1 Daraus abgeleitete Strategie-Änderungen gegenüber dem Prompt

1. **Universe-Priorität:**
   - (A) **frisch migrierte Tokens** (PumpSwap) mit einem Beobachtungsfenster
     von **3–15 Min nach der Migration**
   - (B) Trending, nur mit allen Filtern
   - (C) Bonding-Curve-Tokens kurz vor der Graduation, **nur Paper**, bis das
     Turnier etwas anderes zeigt. Gründe: höhere Roundtrip-Kosten (≈ 2 × 1,25 %
     Curve-Fee + 2 × 0,5 % PumpPortal) und eine schlechtere Basisrate.
2. **Kostenmodell als Pflicht-Gate:** Vor jedem Kauf schätzt der Core die
   Roundtrip-Kosten:
   - DEX-Fees in beide Richtungen
   - **Jupiter-Gebühr 0,5 % pro Seite bei Tokens unter 24 h**
   - Price Impact bei Kauf und Verkauf
   - Priority Fee, Tip, ggf. PumpPortal-Fee
   - **ATA-Rent ≈ 0,002 SOL**

   Er kauft nur, wenn das erste TP-Ziel netto mindestens 3× die Kosten deckt.
   Nach einem Komplettverkauf schließen wir das Token-Konto und holen die Rent
   zurück.
3. **Mindest-Positionsgröße:** Fixkosten dürfen höchstens 1 % der Position
   ausmachen. Wenn 0,5–2 % des Budgets darunter fallen, warnt die UI: „Budget
   zu klein für sinnvolle Positionsgrößen.“
4. **Score-Gewichtung:** Manipulationsresistente Features (eindeutige Käufer,
   Holder-Wachstum, Konzentration früher Käufer, organischer Volumenanteil)
   werden höher gewichtet als rohes Volumen und Buy/Sell-Ratio (§5.3).
5. **Paper-Realismus:**
   - Fills auf Basis echter Pool-Reserven (lokale AMM-Mathematik, ohne
     API-Kosten)
   - bei Kandidaten zusätzlich ein Quote-only-`/order`
   - simulierte Latenz: Re-Quote nach X ms
   - Fehlschlagquote: z. B. 5–10 % fehlgeschlagene Transaktionen
6. **Statistische Strenge (§5.7):**
   - Parameter werden vor einer Messperiode eingefroren.
   - Walk-Forward-Validierung, Bootstrap-Konfidenzintervalle,
     Holm-Korrektur im Turnier
   - Das LIVE-Gate prüft mehr als nur „Expectancy > 0“.
7. **Regime-Filter** wie oben, mit Anzeige im Dashboard.

Die Startwerte aus dem Prompt (SL −30 %, 50 % bei 2x, Trailing −25 %, kein
Kauf nach > +40 % in 5 Min) bleiben **Hypothesen**. Sie laufen im Turnier gegen
Varianten.

---

## 4. Architektur

```
┌──────────────────────── Windows-Desktop ─────────────────────────┐
│  Electron Main (Tray, Toasts, Fenster, safeStorage, Autostart)   │
│     │ startet/überwacht            ▲ Events (Toasts)             │
│     ▼                              │                             │
│  ┌──────────── CORE (utilityProcess / später `node core.js`) ──┐ │
│  │ api/     HTTP+WS auf 127.0.0.1:<port>, Bearer-Token         │ │
│  │ feeds/   PumpPortalFeed · RpcFeed · MarketData-Adapter       │ │
│  │          (DexScreener, GeckoTerminal, Birdeye) · RugCheck    │ │
│  │ scanner/ → Kandidaten → Beobachtungsfenster                  │ │
│  │ filters/ Hard-Filter (reine Funktionen)                      │ │
│  │ scoring/ Score 0–100 mit Aufschlüsselung (reine Funktionen)  │ │
│  │ strategy/ N Strategie-Instanzen → erzeugen nur „Intents“     │ │
│  │ risk/    RiskGuard (einziger Weg zu einer ApprovedOrder)     │ │
│  │ exec/    PaperExecutor | LiveExecutor(Jupiter, PumpPortal)   │ │
│  │          TxInspector · Simulation · Fees · Retry · Failover  │ │
│  │ positions/ PositionManager · ExitEngine                      │ │
│  │ wallet/  KeyVault · WalletReader · TransferService           │ │
│  │ store/   SQLite (better-sqlite3), Migrationen               │ │
│  │ analytics/ Metriken · Turnier · Vorschläge · Backtest        │ │
│  │ infra/   RateLimiter · CircuitBreaker · Logger · Config      │ │
│  └──────────────────────────────────────────────────────────────┘ │
│     ▲ WS/HTTP (nur localhost, Token)                              │
│  Renderer (React, Vite, Lightweight Charts) – reiner Client       │
└───────────────────────────────────────────────────────────────────┘
```

### 4.1 Repo-Struktur (npm workspaces, keine weiteren Monorepo-Tools)

```
memeradar/
  packages/shared/   Typen, zod-Schemas der lokalen API, Konstanten
  packages/core/     Bot-Engine, headless lauffähig (Node ≥ 22)
  apps/desktop/      Electron main + preload + renderer (React)
  PLAN.md  README.md  package-lock.json
```

### 4.2 Prozess- und Sicherheitsmodell

- **Core als `utilityProcess`** von Electron:
  - echter Node-Prozess, getrennt von der UI
  - stürzt die UI ab, läuft der Bot weiter. Die Tray-App hält ihn am Leben.
  - Auf einem VPS startet derselbe Code per `node core.js`.
- **Lokale API:** Bindet nur an `127.0.0.1` und erwartet einen zufälligen
  256-Bit-Token pro Start. Der Token kommt über preload in den Renderer. Kein
  CORS, CSP `connect-src` nur auf diesen Port. Für einen VPS später: nur über
  SSH-Tunnel/WireGuard, nie offen ins Internet.
- **Renderer-Härtung:** `contextIsolation`, `sandbox`, `nodeIntegration: false`,
  strikte CSP, keine Remote-Inhalte. Externe Links (Solscan) öffnen im
  System-Browser.
- **Electron Fuses:** `RunAsNode` aus, `OnlyLoadAppFromAsar` an, ASAR-Integrität
  an, `NODE_OPTIONS`/`--inspect` aus.

### 4.3 Wallet- und Key-Konzept

- **Hauptwallet:** Wir speichern nur die öffentliche Adresse. Erkennt das
  Eingabefeld 12/24 Wörter oder einen Base58-Private-Key, blockiert es die
  Eingabe mit dem Hinweis: „Niemals Seed Phrase/Private Key der Hauptwallet
  eingeben!“
- **Bot-Wallet:** Der Keypair wird in der App erzeugt oder als Private Key
  einer *separaten* Wallet importiert.
- **Verschlüsselung in zwei Schichten:**
  1. AES-256-GCM mit einem Schlüssel aus dem Nutzerpasswort (scrypt über
     `node:crypto`, ohne Zusatzpaket).
  2. Diesen Blob verschlüsselt Electron `safeStorage` (DPAPI, async API)
     zusätzlich.
  - **Begründung für das Pflicht-Passwort im LIVE-Modus (Abweichung vom
    Prompt):** Laut Electron-Doku schützt DPAPI nur vor *anderen Windows-Nutzern*,
    nicht vor Schadsoftware, die als derselbe Nutzer läuft.
  - Auf einem VPS gilt nur Schicht 1. Das Passwort wird beim Start interaktiv
    oder per Unlock-Request über die API eingegeben, nie über eine Env-Variable.
- **Im Speicher:**
  - Der Key wird als **nicht extrahierbarer `CryptoKey`** importiert (Kit:
    `createKeyPairFromBytes(bytes, false)`).
  - Die Rohbytes werden sofort mit Nullen überschrieben.
  - Der Key verlässt den Core nie. Kein API-Endpunkt gibt ihn zurück. Ein Export
    ist nur über einen eigenen Dialog mit Passwort möglich, und zwar in Main,
    nicht über den Core.
- **TxInspector (zusätzlich zum Prompt, sicherheitskritisch):** Wir signieren
  Transaktionen, die Dritte gebaut haben (Jupiter, PumpPortal). Vor *jeder*
  Signatur prüft der TxInspector:
  - Fee-Payer ist die Bot-Wallet.
  - Nur erlaubte Programme (Jupiter-Router, Pump, PumpSwap, Token/Token-2022,
    ATA, ComputeBudget, System-Transfer nur an bekannte Tip-Konten).
  - **Die Simulation zeigt:** SOL-Abfluss ≤ genehmigter Betrag + Gebührenlimit,
    Token-Zufluss ≥ `minOut`, keine weiteren Konten mit Saldoverlust.
  - Schlägt eine Prüfung fehl, wird **nicht signiert** und der Vorfall geloggt.
- **TransferService:**
  - Überweisungen gehen nur an die Whitelist-Adresse (Hauptwallet).
  - Jede Überweisung braucht einen manuellen Dialog und das Passwort.
  - **Ändert sich die Whitelist, gilt 24 h Wartezeit** (Schutz bei
    kompromittierter UI).
  - Der Strategie-Code hat keinen Zugriff auf den TransferService.

---

## 5. Fachlogik

### 5.1 Pipeline („billig vor teuer“)

```
Discovery (PumpPortal: newToken/migration, DexScreener-Trending)
  → Stufe 0  lokal, gratis: Duplikate, Blacklist (Creator/Mint), Mindestalter
  → Stufe 1  1 RPC-Call: Mint-/Freeze-Authority, Supply, Token-Programm
  → Beobachtungsfenster (1–15 Min, je Strategie): Trades sammeln
            (PumpPortal-Trade-Abo bzw. Snapshots), Features aufbauen
  → Stufe 2  Holder-Analyse (RPC getTokenLargestAccounts + Owner-Auflösung),
            Bundle-/Sniper-/Frühkäufer-Konzentration, Dev-Anteil
  → Stufe 3  RugCheck-Summary (gecacht)
  → Score ≥ Schwelle? Parabolik-Check? Regime ok?
  → Stufe 4  Jupiter Quote Kauf + Quote Verkauf (Exit-Test, Price Impact)
  → Kostenmodell-Gate → Intent → RiskGuard → Executor
```

Jede Ablehnung wird mit Grund und Stufe gespeichert (für die Analyse
„was hätte passiert, wenn …“).

### 5.2 Hard-Filter (konfigurierbar, Startwerte = Hypothesen)

Ein Filter, der nicht ermittelt werden kann, zählt als **nicht bestanden**.

| Filter | Startwert |
|---|---|
| Mint-Authority und Freeze-Authority | beide `null` |
| Token-2022-Extensions | keine Transfer-Fee, kein Permanent Delegate, kein Transfer-Hook |
| LP | verbrannt/gelockt ≥ 95 % bzw. Pool von PumpSwap-Migration (Protokoll-LP) bzw. Curve-Status plausibel |
| Top-10-Holder ohne Pool/Curve | ≤ 30 % |
| Dev-/Creator-Anteil | ≤ 5 % (konfigurierbar bis 10 %) |
| Bundle-/Sniper-Cluster (gleicher Slot, gleiche Funding-Quelle) | < 30 % (Start: 20 %) |
| **Supply der ersten 20 Käufer (neu)** | ≤ 25 % |
| **Graduation-Dauer / eindeutige Käufer (neu)** | Graduation < 5 Min **und** < 150 eindeutige Käufer → ablehnen |
| Mindest-Liquidität | ≥ 20.000 USD bzw. Äquivalent in SOL |
| Creator | nicht auf der Blacklist (eigene + RugCheck `rugged`) |
| Exit-Test | Verkaufs-Quote vorhanden, Price Impact Verkauf ≤ 5 %, Roundtrip-Verlust ≤ Kostenbudget |
| RugCheck | `score_normalised` ≤ 30, kein `danger`-Risk, `rugged = false` |

### 5.3 Score 0–100 (Start-Gewichte, im Turnier variiert)

| Feature | Gewicht |
|---|---|
| Wachstum eindeutiger Käufer (pro Min, gegen Median des Universe) | 20 |
| Holder-Wachstum und Verteilung (Gini / Top-10-Trend fallend) | 15 |
| Organischer Volumenanteil (ohne Wash-Muster, Wallet-Alter > X) | 15 |
| Buy/Sell-Verhältnis (nach eindeutigen Wallets, nicht nach Anzahl) | 10 |
| Volumenbeschleunigung (5-Min gegen vorherige 5-Min) | 10 |
| Liquiditätstiefe / Price Impact bei Positionsgröße | 10 |
| Smart-Money (selbst verifizierte Wallets) | 10 |
| Sicherheits-Restrisiko (RugCheck-Warnungen, Konzentration) | 10 (als Abzug) |
| Social (optional, später) | 0 |

- **Parabolik-Sperre:** kein Kauf bei > +40 % in 5 Min oder > +100 % in 15 Min.
- **Kauf** ab Score ≥ 70 (Start).

### 5.4 Positionsgröße und Limits (Startwerte)

- Fix 1 % des Bot-Budgets pro Trade (Bereich 0,5–2 %). Mindestgröße laut §3.1.3.
- Max. 5 offene Positionen, max. 10 % Gesamt-Exposure.
- Max. 1 Einstieg pro Token (kein Nachkaufen, keine Martingale).

### 5.5 Exits (Priorität von oben nach unten)

1. **Notausstieg:**
   - Liquidität −30 % gegen Einstieg
   - Dev/Creator verkauft > 20 % seines Bestands
   - Freeze/Mint-Authority taucht auf (Token-2022)
   - Smart-Money-Exit
2. **Stop-Loss:** −30 % netto (Kosten eingerechnet).
3. **TP-Leiter:** 50 % bei 2x netto, danach Trailing-Stop −25 % vom Hoch.
   Der Stop des Rests liegt mindestens beim Einstand.
4. **Time-Stop:** kein neues Hoch innerhalb von 20 Min **oder** Haltedauer
   > 60 Min → verkaufen.
5. **Datenausfall:** Kein Preis-Update für > 30 s bei offener Position → Alarm.
   Nach > 120 s: konservativer Exit über ein Jupiter-Quote, falls verfügbar.

Exit-Orders haben im Rate-Limiter immer Vorrang.

### 5.6 RiskGuard (einzige Instanz, nicht umgehbar)

- **Technik:**
  - Executors akzeptieren nur `ApprovedOrder`-Objekte.
  - Diese kann nur RiskGuard erzeugen: privater Konstruktor plus eine
    `WeakSet`-Registrierung, die der Executor zur Laufzeit prüft.
  - Eine `ApprovedOrder` ist einmalig verwendbar und läuft nach 10 s ab.
  - Strategien bekommen keinen Executor-Zugriff.
- **Prüfungen vor jedem Kauf:**
  - Modus: LIVE nur mit freigeschaltetem Gate und entsperrtem Vault
  - Gesamtbudget, max. SOL pro Trade, max. offene Positionen, max. Exposure
  - **Tagesverlust-Limit:** realisiert + unrealisiert → Auto-Stopp und Toast
  - SOL-Reserve für Gebühren (Start 0,05 SOL)
  - Max. Slippage, max. Price Impact
  - Max. Trades pro Stunde
  - Cooldown pro Token
  - Circuit-Breaker nach N fehlgeschlagenen Transaktionen
  - Datenfrische
- **Verkäufe:** RiskGuard prüft nur Plausibilität und Slippage-Obergrenze.
  Verkäufe werden nie wegen Budget-Limits blockiert.
- **Not-Aus:** stoppt alle Strategien sofort und widerruft offene
  `ApprovedOrder`s. Optional „alle Positionen verkaufen“ (Market-Sells mit
  erhöhter Slippage-Obergrenze, mit eigener Bestätigung).

### 5.7 Modi, Turnier und LIVE-Gate

- **PAPER (Standard):**
  - simulierte Fills aus Pool-Reserven bzw. Quote
  - Gebühren laut Kostenmodell, Latenz, Fehlschlagquote
  - eigene virtuelle Wallet pro Strategie
- **Turnier:**
  - N Strategie-Konfigurationen laufen parallel auf denselben Kandidaten
  - Parameter werden pro Messperiode eingefroren
  - Ranking nach Expectancy mit Bootstrap-95-%-KI und Holm-korrigierten
    p-Werten
- **LIVE-Gate (Vorschlag, strenger als im Prompt):**
  1. ≥ 100 abgeschlossene Paper-Trades **dieser** eingefrorenen Konfiguration
  2. Expectancy nach Kosten > 0 **und** untere Grenze des Bootstrap-KI > −X
     (Start X = 0, d. h. KI komplett positiv)
  3. Max. Drawdown im Paper-Modus ≤ Tagesverlust-Limit × 3
  4. Danach LIVE mit **Mini-Beträgen** (z. B. 0,02 SOL/Trade, max. 0,5 SOL
     Budget) für weitere 50 Trades
  5. Erst dann sind die regulären Größen erlaubt.
  - Jeder Schritt braucht einen expliziten Klick, das Passwort und einen
    Bestätigungsdialog.
- **Lernschleife:**
  - Jeder Trade wird mit allen Features gespeichert.
  - Kennzahlen: Winrate, Expectancy, Profit Factor, Max Drawdown, Ø Haltedauer,
    Kostenanteil.
  - Vergleich „Gewinner vs. Verlierer“ pro Feature.
  - Parameter-Vorschläge zeigt die App nur an. Ein Vorschlag wird nur in eine
    **neue Paper-Konfiguration** übernommen, nie direkt live.

### 5.8 Neustart und Fehlertoleranz

- Alle Order-Zustände liegen in SQLite (`pending → sent → confirmed/failed`).
  Beim Start werden offene Signaturen per `getSignatureStatuses` abgeglichen.
- Positionen werden beim Start gegen On-Chain-Salden abgeglichen
  (`getTokenAccountsByOwner`). Bei Abweichung pausiert der Bot und zeigt einen
  Hinweis an.
- Rate Limits: Token-Bucket pro Anbieter, `Retry-After` beachten,
  exponentieller Backoff mit Jitter, Circuit-Breaker pro Endpunkt.

---

## 6. Datenmodell (SQLite, versionierte Migrationen)

| Tabelle | Inhalt |
|---|---|
| `tokens` | Mint, Symbol, Creator, Programm, Quelle, `created_at`, `migrated_at`, Pool |
| `token_snapshots` | Zeitreihe: Preis, Liquidität, Holder, Käufer, Volumen |
| `candles` | Eigene OHLCV-Kerzen (1 s/1 m/5 m) pro Pool |
| `signals` | Features (JSON), Score-Aufschlüsselung, Strategie-ID, Entscheidung und Grund |
| `orders` | Intent, `ApprovedOrder`-ID, Route, Quote, Signatur, Status, Fehler |
| `fills` | Menge, Preis, Gebühren (aufgeschlüsselt), SOL/USD- und SOL/EUR-Kurs |
| `positions` | offen/geschlossen, Stop/TP-Level, Hoch seit Einstieg |
| `trades` | abgeschlossene Roundtrips (für Analytics und CSV) |
| `wallet_snapshots` | Salden Bot- und Hauptwallet |
| `blacklist_creators`, `smart_wallets` | inkl. eigener Track-Record-Metriken |
| `strategy_configs`, `strategy_runs` | eingefrorene Parameter, Messperioden |
| `fx_rates` | SOL/USD (Jupiter Price API) und USD/EUR (EZB-Referenzkurs, täglich) |
| `events` | strukturierte Logs ohne Secrets |
| `settings` | nicht geheime Einstellungen. Secrets liegen im Vault. |

**CSV-Export (Steuer):**

- Datum/Uhrzeit (UTC + lokal), Token, Mint, Menge, Preis in SOL, Kurs
  SOL/EUR, Wert in EUR, Gebühren in EUR, Signatur, Kurs-Quelle
- Hinweis in der App: keine Steuerberatung

---

## 7. Meilensteine (nach jedem: Tests, Zusammenfassung, Warten auf OK)

| M | Inhalt | Abnahmekriterien / Tests |
|---|---|---|
| **M0** | PLAN.md, API-Check | dieses Dokument, Freigabe durch dich |
| **M1** | Monorepo-Gerüst, Electron-Shell (Tray, Dark-Mode-Layout DE), Core als utilityProcess, lokale API mit Token, SQLite und Migrationen, Logger mit Redaction, Config (zod), Hauptwallet read-only: SOL und Token-Salden + USD/EUR | Vitest: Redaction, Config, API-Auth. Integrationstest mit gemocktem RPC. `npm audit` ohne High/Critical. Exakt gepinnte Versionen, Lockfile. |
| **M2** | (Hinweis: Die Cloud-Umgebung, in der entwickelt wird, lässt keine WebSockets durch ihren Proxy. Der PumpPortal-Stream wird dort gegen aufgezeichnete Nachrichten getestet, der Live-Test läuft auf deinem PC.) PumpPortal-Feed (mit Reconnect, *eine* Verbindung), RPC-Feed, Market-/Security-Adapter, Scanner, Hard-Filter, Score, Kostenmodell, PaperExecutor, PositionManager und ExitEngine (nur Paper), RiskGuard | Vitest: **RiskGuard, Filter, Score, Exit-Logik, Paper-Fills**, Rate-Limiter. Contract-Tests gegen gespeicherte echte Antworten. 24 h Paper-Lauf ohne Absturz (bei dir lokal). |
| **M3** | Charts (Lightweight Charts, Marker, Stop/TP-Linien), Live-Feed mit Solscan-Links, Token-Detail, Positionsliste, Windows-Toasts, optional Telegram | UI-Komponenten-Tests, Screenshot-Prüfung, Toast auf Windows |
| **M4** | KeyVault (zwei Schichten), Bot-Wallet erzeugen/importieren, TxInspector, Simulation, Jupiter-`/order` + `/execute`, PumpPortal-Local + Sender, Priority Fee, Retry/Failover, Transfer an die Whitelist, Not-Aus. **Mini-Beträge.** | Vitest: Vault (falsches Passwort, Manipulation am Ciphertext), TxInspector (bösartige Tx wird abgelehnt), Idempotenz der Order-Zustände. Ein erster LIVE-Trade nur mit 0,01 SOL und nur nach deinem OK. |
| **M5** | Analytics (Kennzahlen, Gewinner vs. Verlierer), Replay-Backtest auf gespeicherten Snapshots, Turnier mit Statistik, LIVE-Gate, Vorschläge, CSV-Export mit EUR | Vitest: Metriken gegen Hand-Beispiele, Bootstrap deterministisch per Seed |
| **M6** | NSIS-Installer (electron-builder), Fuses, Autostart, Updatestrategie, README (Setup, Keys, Sicherheit), Feinschliff | Installer auf Windows 10/11 getestet (durch dich bzw. Windows-CI) |

---

### 7.1 Umsetzungsstand M2 (01.12.2026)

**Umgesetzt:**

- Discovery über den PumpPortal-Stream (eine Verbindung, Reconnect). Fallback ist Jupiter `toptrending/5m`, ab
  dem Curve-Experiment zusätzlich `recent`.
- Features: Jupiter Tokens V2 ist die Hauptquelle (eindeutige Trader und Netto-Käufer in 5 Min, organische
  Käufer, Organic Score, Holder-Veränderung, Audit inkl. `devMints`/`devMigrations`). Dazu kommen DexScreener
  (Reserven, Liquidität, Kursänderungen) und RugCheck (Top-Holder ohne Pool-Konten, Insider, LP, Extensions,
  `creatorBalance`).
- Filter (Stufen: gratis → RugCheck → Quote), Score mit Aufschlüsselung, Kostenmodell.
- RiskGuard mit `ApprovedOrder`, Exit-Regeln netto nach Kosten, Paper-Executor mit echten Jupiter-Quotes.
- Persistenz, Turnier mit 3 Strategien, UI-Seiten Scanner und Positionen sowie Turnier und letzte Trades im
  Dashboard.

**Abweichungen und Lücken (bewusst, für spätere Meilensteine):**

- **Kein RPC-`logsSubscribe`-Feed:** WebSocket-Traffic bei Helius kostet Credits, und Jupiter und DexScreener
  liefern dieselben Signale per Polling günstiger. Kann für schnellere Exits in M4 ergänzt werden.
- **„Supply der ersten 20 Käufer“** (MemeTrans) ist noch nicht berechnet. Dafür braucht es den Trade-Stream ab
  dem Launch. Die Infrastruktur (PumpPortal `subscribeTokenTrade` mit Key) steht, die Auswertung folgt.
  Ersatzweise wirken der Insider-Filter (RugCheck) und der Bundle-Graduation-Filter.
- **Smart Money:** Das Gewicht bleibt ohne Wirkung (`n/a`), bis eine selbst verifizierte Watchlist existiert
  (M5, Analytics).
- **Strategie-Parameter** sind in der UI nur einsehbar, das Bearbeiten über neue Paper-Konfigurationen kommt
  in M5.
- **Notfall-Exit bei Dev-Verkauf** braucht den Creator-Trade-Stream und folgt mit derselben Erweiterung. Der
  Liquiditäts-Notausstieg ist aktiv.
- Der PumpPortal-Stream konnte in der Entwicklungsumgebung nicht live getestet werden (der Proxy lässt keine
  WebSockets durch). Getestet ist er gegen einen lokalen WebSocket-Server, der Live-Test erfolgt auf dem PC
  des Nutzers.

### 7.2 Umsetzungsstand M3 (01.12.2026)

**Umgesetzt:**

- Token-Detail mit Candlestick-Chart (Lightweight Charts v5): Kauf- und Verkaufsmarker, Linien für Einstieg, Stop
  und TP1, 1/5/15 Min.
- Kerzenquellen:
  - Historie: GeckoTerminal-OHLCV mit `currency=token`, also Preise in SOL.
  - Live: eigene 1-Minuten-Kerzen aus den DexScreener-Snapshots, gespeichert in SQLite und nach 14 Tagen
    bereinigt.
- Live-Feed mit Trades und System-Ereignissen, gespeichert im Event-Log und live per Stream.
- Benachrichtigungen:
  - Der Core meldet an den Electron-Hauptprozess, der native Toasts zeigt; ein Klick öffnet den Token.
  - Telegram per Bot-API. Das Bot-Token ist ein verschlüsseltes Secret und erscheint nie in Logs oder
    Fehlertexten (getestet).
  - Was benachrichtigt, ist pro Ereignisart und Kanal einstellbar.

**Hinweise:**

- **GeckoTerminal** (öffentliche API) lieferte im Test schon beim zweiten Aufruf HTTP 429. Deshalb:
  - Abruf nur beim Öffnen eines Charts, 60 s Cache, höchstens 8 Aufrufe/Min.
  - Nach einem Rate-Limit 60 s Pause.
  - Fällt die Historie aus, zeigt der Chart die eigenen Kerzen.
- Native Toasts habe ich unter Linux/Xvfb ausgelöst. Die Darstellung im Windows-Aktionscenter prüft der Nutzer
  (AppUserModelID ist gesetzt).

### 7.3 Umsetzungsstand M4 (01.12.2026)

**Umgesetzt:**

- **KeyVault:**
  - Verschlüsselung: scrypt + AES-256-GCM, die Adresse dient als AAD. Darüber legt der Electron-Hauptprozess die
    DPAPI-Schicht (`vault.bin`, ohne Klartext-Fallback).
  - Im Speicher liegt nur ein nicht extrahierbarer Signer.
  - Schutz: Fehlversuch-Sperre, Import der Hauptwallet wird abgelehnt, Backup-Export nur mit Passwort.
- **TxInspector:**
  - Statische Prüfungen: Fee-Payer und einziger Signer, Allowlist für Programme und Instruktionen, Auflösung der
    Lookup-Tabellen, Priority-Fee-Limit.
  - Simulation mit Prüfung der Saldo-Änderungen.
  - **Gegen eine echte Jupiter-Transaktion validiert:** Mainnet-Simulation ohne Signatur, akzeptiert; die
    Gegenproben werden abgelehnt.
- **Live-Executor:**
  - Ablauf: Jupiter `/order` (nur Metis-Router) → Inspector → lokale Signatur → `/execute`.
  - Die Signatur wird vor dem Senden gespeichert. Verlorene Antworten werden on-chain aufgelöst, ohne die Order
    zu wiederholen; eine ungeklärte Order sperrt den Token.
  - Abgleich nach einem Neustart.
- **Bot-Wallet-Funktionen:**
  - Whitelist mit 24 h Verzögerung bei Änderungen.
  - Auszahlung nur an die Whitelist-Adresse.
  - Manueller Ausführungstest mit 0,01 SOL.
- **LIVE-Gate und Engine:**
  - LIVE-Gate mit Mini-LIVE-Limits im RiskGuard.
  - In der Engine sind Paper- und LIVE-Buchführung getrennt. Ist der Tresor gesperrt, warnt die Engine, statt
    einen Verkauf zu versuchen.
  - Not-Aus: Widerruf aller Freigaben über einen Epochen-Zähler, optional Komplettverkauf.
- **Tests:** 173 Vitest-Tests, darunter bösartige Transaktionen, verlorene `/execute`-Antwort, abgelaufener
  Blockhash, Klartext-Suche in Logs und Dateien. Dazu ein E2E-Test: Wallet in der echten App anlegen
  (DPAPI-Weg).

**Bewusste Einschränkungen:**

- LIVE nur über Jupiter Metis. JupiterZ (RFQ, zweiter Signer), DFlow und OKX sind ausgeschlossen, damit der
  Inspector jede Transaktion vollständig versteht. Paper-Quotes nutzen dieselbe Router-Auswahl, damit Paper und LIVE
  vergleichbar sind.
- Kein LIVE-Pfad über PumpPortal: Bonding-Curve-Tokens sind laut Plan nur Paper.
- Token-Konten werden nach einem Komplettverkauf noch nicht geschlossen; die Rent von ca. 0,002 SOL pro Token
  bleibt gebunden. Das folgt in M5/M6.
- Ein echter Mainnet-Swap mit Signatur wurde in der Entwicklungsumgebung **nicht** ausgeführt, weil es dort keine
  Wallet mit Guthaben gibt und kein Geld bewegt werden soll. Der erste echte Test ist der „Ausführungstest“ mit
  0,01 SOL, nur nach ausdrücklicher Zustimmung des Nutzers.

## 8. Risiken und Gegenmaßnahmen

| Risiko | Wahrsch. | Auswirkung | Gegenmaßnahme |
|---|---|---|---|
| **Keine Edge vorhanden** (Studienlage) | hoch | Kapitalverlust | PAPER als Standard, strenges LIVE-Gate, kleine Größen, Regime-Filter, ehrliche Kennzahlen |
| Überanpassung im Turnier | hoch | Scheinbare Edge, die live verschwindet | eingefrorene Parameter, Walk-Forward, Holm-Korrektur, Mini-LIVE-Phase |
| Rug/Honeypot/Token-2022-Fallen | hoch | Totalverlust der Position | Hard-Filter, Exit-Test, TxInspector, kleine Positionen |
| Key-Diebstahl durch Malware auf dem PC | mittel | Verlust des Bot-Budgets | separate Bot-Wallet mit kleinem Budget, zwei Verschlüsselungsschichten mit Passwort, Whitelist mit 24 h Verzögerung, regelmäßiges Abschöpfen in die Hauptwallet |
| Bösartige/fehlerhafte Tx von einer Drittanbieter-API | gering | Verlust | TxInspector mit Simulation und Saldo-Delta-Prüfung |
| API-Änderungen (Jupiter, PumpPortal, Pump-Programm) | hoch | Ausfall/Fehltrades | Adapter, zod-Validierung, Contract-Tests, Health-Check → degradiert statt raten |
| Rate Limits (Jupiter 1 RPS, Helius-Credits, WS-Metering) | hoch | verpasste Exits | Prioritäts-Queue (Exits zuerst), Caching, Billig-vor-teuer-Pipeline, Credit-Zähler im Dashboard |
| RPC-Ausfall | mittel | Blindflug bei offenen Positionen | Failover-Liste, Datenfrische-Alarm, konservativer Exit |
| Gebühren fressen den Ertrag | hoch | negative Expectancy | Kostenmodell-Gate, Mindest-Positionsgröße, ATA schließen |
| MEV/Sandwiching gegen uns | mittel | schlechtere Fills | enge Slippage, Sender mit `mev-protect`, Jupiter-Landing |
| Supply-Chain-Angriff (npm) | mittel | Key-Diebstahl | ~10 direkte Abhängigkeiten, exakte Pins, `npm ci`, `npm audit`, keine unnötigen Install-Scripts, Fuses |
| Unsigned Installer (SmartScreen-Warnung) | sicher | Nutzer-Irritation | Hinweis im README. Code-Signing-Zertifikat optional. |
| Steuerliche Fehler | mittel | Nachzahlungen | vollständiger CSV-Export mit EUR-Kursen und Quelle, Hinweis „keine Steuerberatung“ |
| Regulatorik/ToS | gering | Sperre | nur offizielle APIs, kein Scraping (kein Axiom o. ä.), keine Manipulation |

---

## 9. Entscheidungen (freigegeben am 01.12.2026)

1. **Repository:**
   - Ein privates GitHub-Repo `memeradar` wird angelegt (durch dich, da in
     dieser Sitzung kein GitHub-Konto verbunden ist).
   - Bis dahin versioniere ich lokal mit Git.
2. **Netzwerk:** Die Cloud-Umgebung hat vollen Zugriff. Gesperrt war nur das
   Werkzeug, mit dem ich Webseiten lese. Contract-Tests laufen mit echten
   Antworten.
3. **RPC:** Helius-Free-Plan plus ein zweiter RPC als Failover (z. B. der
   öffentliche Mainnet-RPC, nur für Lesezugriffe).
4. **PumpPortal-API-Key** für Trade-Streams: ja.
5. **Passwort-Pflicht** für LIVE: ja.
6. **Strengeres LIVE-Gate** (§5.7): ja.
7. **Universe-Fokus** auf post-Migration, Bonding-Curve nur Paper: ja.
8. **Windows-Build:** per GitHub Actions (`windows-latest`), alternativ lokal
   mit `npm run dist`.

---

## 10. Quellen

**APIs**

- Jupiter Swap V2, Order & Execute: https://developers.jup.ag/docs/swap/order-and-execute
- Jupiter API-Referenz /order, /execute: https://developers.jup.ag/docs/api-reference/swap/execute
- Jupiter Swap-Übersicht (Konsolidierung Ultra/Metis): https://developers.jup.ag/docs/swap
- Jupiter Rate Limits: https://developers.jup.ag/docs/portal/rate-limits.md
- Jupiter Pläne/Migration: https://developers.jup.ag/docs/portal/migration
- Jupiter Changelog 03/2026: https://developers.jup.ag/changelog/2026-03
- PumpPortal Real-time Data: https://pumpportal.fun/data-api/real-time/
- PumpPortal Local Transaction API: https://pumpportal.fun/local-trading-api/trading-api/
- PumpPortal Fees: https://pumpportal.fun/fees/
- RugCheck Swagger: https://api.rugcheck.xyz/swagger/doc.json
- GeckoTerminal Public API: https://api.geckoterminal.com/api/v2
- PumpPortal (Solana Compass, Gebühr 0,5 %): https://solanacompass.com/projects/pumpportal
- PumpPortal Trading-API README (Drittquelle): https://github.com/thetateman/Pump-Fun-API/blob/main/README.md
- Helius Pläne/Credits: https://helius.dev/docs/billing/plans · https://helius.dev/docs/billing/credits
- Helius LaserStream-WebSockets: https://www.helius.dev/blog/laserstream-websockets
- Helius Sender (swqos_only): https://www.helius.dev/docs/sending-transactions/sender-swqos-only
- Helius Trades landen: https://www.helius.dev/docs/sending-transactions/guides/land-trades-with-sender.md
- DexScreener API-Referenz: https://docs.dexscreener.com/api/reference
- DEX-API-Vergleich 2026 (Rate Limits): https://coinpaprika.com/education/best-free-dex-api-2025-dexpaprika-vs-dextools-vs-geckoterminal-vs-dexscreener-vs-birdeye
- CoinGecko/GeckoTerminal Pool-OHLCV: https://docs.coingecko.com/reference/ohlcv
- CoinGecko Launchpad-Daten-Changelog: https://docs.coingecko.com/changelog/launchpad-data-support-honeypot-improvement
- Birdeye Rate Limiting/Pakete: https://docs.birdeye.so/docs/rate-limiting · https://docs.birdeye.so/reference/data-accessibility-by-packages
- RugCheck-Wrapper (Endpunkte): https://zazza123.github.io/cyhole/interactions/rugcheck/interaction.html
- RugCheck-Felder (Drittquelle): https://clawhub.ai/rugcheck
- Pump.fun-Gebühren 2026: https://blofin.com/en/academy/education/pumpfun/pump-fun-fees-explained
- Pump.fun-Graduation-Schwelle (arXiv): https://arxiv.org/html/2602.14860v1
- Electron safeStorage: https://electronjs.org/docs/latest/api/safe-storage
- Electron Releases: https://releases.electronjs.org/
- @solana/kit Releases: https://github.com/anza-xyz/kit
- web3.js v3 (Kit-basiert): https://solanacompass.com/news/solana-foundation-announces-at-solanaweb3js-v3-a-kit-based-rebuild-of-the-classic-javascript-api-with-a-new-wallet-adapter
- better-sqlite3 Releases: https://www.github.com/WiseLibs/better-sqlite3/releases

**Strategie und Marktstruktur**

- Bitquery, Launchpad-Jahr (1 von 58 graduiert, 79 % tot nach Tag 1): https://bitquery.io/investigations/solana-launchpad-year
- Bitquery, 74 % der Käufer verlieren: https://bitquery.io/investigations/solana-memecoin-traders-lose-money
- Bitquery, Copy-Trading (26 %): https://www.kucoin.com/news/flash/bitquery-study-reveals-74-of-pump-fun-gains-cannot-be-replicated-by-copy-traders
- Arrow Algo, Paper-Studie mit 416 Varianten: https://arrowalgo.com/solana-memecoin-trading/
- MemeTrans/MELT (arXiv 2602.13480): https://arxiv.org/abs/2602.13480
- Pine Analytics, „Exit Liquidity Machines“ (Sniper): https://pineanalytics.substack.com/p/exit-liquidity-machines
- Bitquery, Solana-Volumen/Wash-Trading: https://bitquery.io/blog/solana-volume-numbers-are-a-lie
- Raydium-CLMM-Wash-Trading (22,7 %): https://coinmarketcap.com/academy/article/bitquery-raydium-clmm-wash-trading-bot
- Volume-Bots erklärt: https://madeonsol.com/blog/solana-volume-bots-explained
- Manipulation im Memecoin-Ökosystem (arXiv 2507.01963): https://arxiv.org/html/2507.01963v1
- Jumpbit, Pump.fun-Statistik: https://jumpbit.io/en/resources/research/pump-fun-statistics-launches-graduation-rate-survival
- Solidus Labs (98,6 %, umstritten): https://cryptopotato.com/98-of-tokens-on-pump-fun-are-rug-pulls-or-fraud-report/
- 6,25 % profitabel über 90 Tage: https://www.mitrade.com/insights/news/live-news/article-3-2012817-20260819
- Erkennung riskanter Launches (LaunchWatch-Zahlen): https://www.analyticsinsight.net/meme-coin/how-to-spot-memecoin-scams-and-risky-token-launches
- Graduationsrate 2026 (DEXTools): https://www.dextools.io/news/pump-fun-graduation-collapse-solana-fees-2026
- Graduationsrate nach BOOST (The Block): https://theblock.co/news/defi/2026-07-29-pump-fun-token-graduation-rate-jumps-boost-changes-launch-incentives-409815
