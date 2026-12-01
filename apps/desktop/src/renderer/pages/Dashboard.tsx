import { useState, type ReactNode } from 'react';
import type { WalletOverview } from '@memeradar/shared';
import { api, type LiveState } from '../api';
import { ValueChart } from '../components/ValueChart';
import { AllocationBar, Delta, Movers, TokenAvatar, tokenLabel } from '../components/Widgets';
import type { BotStatus, BotWalletStatus, TradeEvent } from '@memeradar/shared';
import { useEffect } from 'react';
import { fmtAmount, fmtClock, fmtEur, fmtEurShort, fmtPrice, fmtSignedEur, fmtSignedSol, fmtSol, fmtTime, fmtUsd, shortAddr } from '../format';

export function Dashboard({ live, goToSettings, openToken }: { live: LiveState; goToSettings: () => void; openToken: (mint: string) => void }) {
  const w = live.mainWallet;
  const hasWallet = Boolean(live.settings?.mainWalletAddress);

  const bot = live.bot;
  const [wallet, setWallet] = useState<BotWalletStatus | null>(null);
  useEffect(() => {
    const load = () => void api.botWallet().then(setWallet).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);
  const walletTile = !wallet?.exists
    ? { value: '–', sub: 'noch nicht eingerichtet' }
    : { value: wallet.solBalance === null ? '–' : fmtSol(wallet.solBalance), sub: wallet.unlocked ? `entsperrt · ${wallet.mode}` : '🔒 gesperrt' };
  const enabled = bot?.strategies.filter((x) => x.enabled) ?? [];
  const pnlToday = enabled.reduce((a, x) => a + x.todaySol, 0);
  const pnlTotal = enabled.reduce((a, x) => a + x.equitySol - x.startSol, 0);
  const botCards = (
    <div className="grid grid-2">
      <TournamentCard bot={bot} />
      <TradesCard trades={live.trades} openToken={openToken} />
    </div>
  );

  if (!hasWallet) {
    return (
      <div className="stack">
        <BotControls bot={bot} />
        {botCards}
        <section className="card card-glow cta">
          <div className="big">🐸</div>
          <h1>gm! Noch keine Hauptwallet hinterlegt</h1>
          <p className="muted" style={{ maxWidth: 560, margin: '10px auto 18px' }}>
            Trag die <strong>öffentliche Adresse</strong> deiner Hauptwallet ein (Exodus, Trust, Phantom …). Dann siehst du hier
            Gesamtwert, Verlauf, Aufteilung und deine größten Mover. Seed Phrase oder Private Key braucht MemeRadar dafür nie.
          </p>
          <button className="btn btn-primary" onClick={goToSettings}>🔑 Adresse eintragen</button>
        </section>
      </div>
    );
  }

  return (
    <div className="stack">
      <BotControls bot={bot} />

      <div className="grid grid-hero">
        <section className="card card-glow">
          <div className="hero-label">💰 Gesamtwert Hauptwallet</div>
          <div className="hero-value">{w ? fmtEur(w.totals.eur) : '…'}</div>
          <div className="hero-sub">
            <span>{w ? fmtUsd(w.totals.usd) : ''}</span>
            {w && (
              <span title="Kursveränderung der aktuellen Bestände in 24 Stunden">
                <Delta pct={w.change24h.pct} pill />{' '}
                <span className="small">{fmtSignedEur(w.change24h.usd !== null && w.prices.usdPerEur ? w.change24h.usd / w.prices.usdPerEur : null)} in 24 Std.</span>
              </span>
            )}
          </div>
          <div style={{ marginTop: 14 }}>
            <ValueChart updatedAt={w?.updatedAt ?? null} />
          </div>
        </section>

        <div className="tiles">
          <Tile icon="◎" label="SOL-Bestand" value={w ? `${fmtAmount(w.sol.ui)} SOL` : '…'} sub={w ? <>1 SOL = {fmtPrice(w.prices.solUsd)} <Delta pct={w.sol.change24hPct} /></> : ''} />
          <Tile icon="🪙" label="Tokens" value={w ? String(w.tokens.length) : '…'} sub={w ? `${w.tokens.filter((t) => t.usdValue !== null).length} mit Preis` : ''} />
          <Tile icon="🤖" label="Bot-Wallet" value={walletTile.value} sub={walletTile.sub} />
          <Tile
            icon="📊"
            label="Paper-PnL heute / gesamt"
            value={bot ? `${fmtSignedSol(pnlToday)}` : '–'}
            sub={bot ? <>gesamt {fmtSignedSol(pnlTotal)} · {enabled.length} Strategien</> : 'Bot nicht verbunden'}
          />
        </div>
      </div>

      {botCards}

      {w && (
        <div className="grid grid-2">
          <section className="card">
            <div className="card-head">
              <h2>🥧 Aufteilung</h2>
              <span className="small faint">Anteil am bewerteten Gesamtwert</span>
            </div>
            <AllocationBar overview={w} />
          </section>
          <section className="card">
            <div className="card-head">
              <h2>🚀 Top-Mover 24h</h2>
              <span className="small faint">größte Kursbewegung</span>
            </div>
            <Movers overview={w} />
          </section>
        </div>
      )}

      <HoldingsCard overview={w} />
    </div>
  );
}

function BotControls({ bot }: { bot: BotStatus | null }) {
  const [busy, setBusy] = useState(false);
  const [emergency, setEmergency] = useState(false);
  const [sellAll, setSellAll] = useState(false);
  const state = bot?.state ?? 'stopped';
  const fireEmergency = async () => {
    setBusy(true);
    try {
      await api.emergency(sellAll);
    } finally {
      setBusy(false);
      setEmergency(false);
      setSellAll(false);
    }
  };
  const send = async (c: 'start' | 'pause' | 'stop') => {
    setBusy(true);
    try {
      await api.botCommand(c);
    } finally {
      setBusy(false);
    }
  };
  const label = state === 'running' ? '🟢 Läuft – scannt und handelt (Paper)' : state === 'paused' ? '⏸ Pausiert – beobachtet weiter, kauft nicht' : '😴 Gestoppt';
  return (
    <section className="card row between">
      <div>
        <h2 style={{ margin: 0 }}>🎛️ Bot-Steuerung · <span className="muted">{label}</span></h2>
        <div className="muted small">
          {bot ? `${bot.observing} in Beobachtung · 24h: ${bot.counters.seen} gesehen, ${bot.counters.bought} gekauft, ${bot.counters.rejected} verworfen` : 'Core nicht verbunden'}
          {' · '}PAPER ist Standard, LIVE erst nach Freigabe-Gate.
        </div>
      </div>
      <div className="row gap">
        <button className="btn btn-primary" disabled={busy || !bot || state === 'running'} onClick={() => void send('start')}>🚀 Start</button>
        <button className="btn" disabled={busy || state !== 'running'} onClick={() => void send('pause')}>⏸ Pause</button>
        <button className="btn" disabled={busy || state === 'stopped'} onClick={() => void send('stop')}>⏹ Stopp</button>
        <button className="btn btn-danger" disabled={!bot} onClick={() => setEmergency(true)}>🛑 Not-Aus</button>
      </div>
      {emergency && (
        <div className="modal-backdrop" role="presentation" onClick={() => setEmergency(false)}>
          <div className="modal" style={{ maxWidth: 560 }} role="dialog" aria-modal="true" aria-label="Not-Aus" onClick={(e) => e.stopPropagation()}>
            <h1 style={{ fontSize: 22 }}>🛑 Not-Aus</h1>
            <p>Stoppt den Bot sofort, schaltet auf PAPER und widerruft alle noch nicht ausgeführten Freigaben.</p>
            <label className="row gap">
              <input type="checkbox" checked={sellAll} onChange={(e) => setSellAll(e.target.checked)} />
              Zusätzlich <strong>alle offenen Positionen verkaufen</strong> (Paper und LIVE, mit erhöhter Slippage-Toleranz)
            </label>
            <div className="row gap" style={{ marginTop: 14 }}>
              <button className="btn btn-danger" disabled={busy} onClick={() => void fireEmergency()}>{busy ? 'Läuft …' : '🛑 Jetzt auslösen'}</button>
              <button className="btn" onClick={() => setEmergency(false)}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function TournamentCard({ bot }: { bot: BotStatus | null }) {
  const rows = bot?.strategies ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2>🏁 Strategie-Turnier (Paper)</h2>
        <span className="small faint">Startwerte = Hypothesen</span>
      </div>
      <table className="table compact">
        <thead>
          <tr>
            <th>Strategie</th>
            <th className="num">Equity</th>
            <th className="num">PnL</th>
            <th className="num">Trades</th>
            <th className="num">Winrate</th>
            <th className="num">Ø/Trade</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.id} className={s.enabled ? '' : 'dim'} title={s.description}>
              <td>
                <strong>{s.name}</strong>
                <div className="small faint">{!s.enabled ? 'deaktiviert' : s.halted ? `⛔ ${s.halted}` : `${s.openPositions} offen`}</div>
              </td>
              <td className="num">{fmtSol(s.equitySol)}</td>
              <td className="num">{fmtSignedSol(s.equitySol - s.startSol)}</td>
              <td className="num">{s.closedTrades}</td>
              <td className="num">{s.winRate === null ? '–' : `${Math.round(s.winRate * 100)} %`}</td>
              <td className="num">{s.expectancySol === null ? '–' : fmtSignedSol(s.expectancySol)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small faint" style={{ marginBottom: 0 }}>
        LIVE-Freigabe erst nach ≥ 100 Paper-Trades einer eingefrorenen Konfiguration mit positiver Expectancy nach Kosten.
      </p>
    </section>
  );
}

function TradesCard({ trades, openToken }: { trades: TradeEvent[]; openToken: (mint: string) => void }) {
  const rows = trades.slice(0, 8);
  return (
    <section className="card">
      <div className="card-head">
        <h2>⚡ Letzte Trades</h2>
        <span className="small faint">📄 Paper</span>
      </div>
      {rows.length === 0 ? (
        <p className="muted">Noch keine Trades. Starte den Bot – gekauft wird nur, wenn wirklich alle Checks grün sind. 🐸</p>
      ) : (
        <div className="movers">
          {rows.map((t) => (
            <div key={t.id} className="mover clickable" title={t.reason} onClick={() => openToken(t.mint)}>
              <TokenAvatar symbol={t.symbol ?? t.mint.slice(0, 4)} />
              <div>
                <div className="nm">
                  {t.side === 'buy' ? '🟢 Bought' : '🔴 Sold'} ${t.symbol ?? t.mint.slice(0, 4)} – {t.side === 'buy' ? fmtSol(t.solAmount) : t.pnlPct !== null ? `${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(0)} %` : fmtSol(t.solAmount)}
                </div>
                <div className="sub">{fmtClock(t.ts)} · {t.reason}</div>
              </div>
              {t.side === 'sell' ? <Delta pct={t.pnlPct} pill /> : <span className="note">{fmtSol(t.solAmount)}</span>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Tile({ icon, label, value, sub }: { icon: string; label: string; value: string; sub: ReactNode }) {
  return (
    <section className="card tile">
      <div className="label">
        <span aria-hidden>{icon}</span> {label}
      </div>
      <div className="value">{value}</div>
      <div className="sub">{sub}</div>
    </section>
  );
}

function HoldingsCard({ overview }: { overview: WalletOverview | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.mainWallet(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aktualisierung fehlgeschlagen');
    } finally {
      setBusy(false);
    }
  };

  if (!overview) {
    return (
      <section className="card">
        <h2>💼 Bestände</h2>
        <p className="muted">Bestände werden geladen … 🛰️</p>
      </section>
    );
  }

  const total = overview.totals.eur ?? 0;
  const share = (eur: number | null) => (eur && total > 0 ? eur / total : 0);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>💼 Bestände</h2>
          <button className="link mono small" onClick={() => void window.memeradar.openExternal(`https://solscan.io/account/${overview.address}`)}>
            {shortAddr(overview.address)} ↗ Solscan
          </button>
        </div>
        <div className="row gap">
          <span className="muted small">Stand {fmtTime(overview.updatedAt)} · {overview.rpcEndpoint}</span>
          <button className="btn btn-sm" onClick={() => void refresh()} disabled={busy}>{busy ? '⏳ Lädt …' : '🔄 Aktualisieren'}</button>
        </div>
      </div>

      {error && <div className="alert alert-bad">{error}</div>}
      {overview.warnings.length > 0 && (
        <div className="notes">
          {overview.warnings.map((m) => (
            <span key={m} className="note">ℹ️ {m}</span>
          ))}
        </div>
      )}

      <table className="table">
        <thead>
          <tr>
            <th>Token</th>
            <th className="num">Menge</th>
            <th className="num">Preis</th>
            <th className="num">24h</th>
            <th className="num">Wert EUR</th>
            <th className="num">Anteil</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <div className="tok">
                <TokenAvatar symbol="SOL" />
                <div>
                  <strong>SOL</strong> <span className="tag-ok">✓</span>
                  <div className="small faint">Solana</div>
                </div>
              </div>
            </td>
            <td className="num">{fmtAmount(overview.sol.ui)}</td>
            <td className="num">{fmtPrice(overview.prices.solUsd)}</td>
            <td className="num"><Delta pct={overview.sol.change24hPct} /></td>
            <td className="num">{fmtEurShort(overview.sol.eurValue)}</td>
            <td className="num"><ShareBar v={share(overview.sol.eurValue)} /></td>
          </tr>
          {overview.tokens.map((t) => (
            <tr key={t.mint}>
              <td>
                <div className="tok">
                  <TokenAvatar symbol={tokenLabel(t)} />
                  <div>
                    <button className="link" title={t.mint} onClick={() => void window.memeradar.openExternal(`https://solscan.io/token/${t.mint}`)}>
                      <strong>{tokenLabel(t)}</strong>
                    </button>{' '}
                    {t.verified && <span className="tag-ok" title="Von Jupiter verifiziert">✓</span>}
                    <div className="small faint">{t.name ?? ''}</div>
                  </div>
                </div>
              </td>
              <td className="num">{fmtAmount(t.uiAmount)}</td>
              <td className="num">{fmtPrice(t.usdPrice)}</td>
              <td className="num"><Delta pct={t.change24hPct} /></td>
              <td className="num">{fmtEurShort(t.eurValue)}</td>
              <td className="num"><ShareBar v={share(t.eurValue)} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        EUR mit EZB-Referenzkurs{overview.prices.fxDate ? ` vom ${overview.prices.fxDate}` : ''}
        {overview.prices.usdPerEur ? ` (1 € = ${overview.prices.usdPerEur} $)` : ''} · Preise &amp; 24h: Jupiter Price API
      </p>
    </section>
  );
}

function ShareBar({ v }: { v: number }) {
  const pct = Math.round(v * 1000) / 10;
  return (
    <span title={`${pct.toLocaleString('de-DE')} %`}>
      <span className="share">
        <i style={{ width: `${Math.min(100, v * 100)}%` }} />
      </span>
      <span className="small muted">{pct < 0.1 && v > 0 ? '<0,1' : pct.toLocaleString('de-DE')} %</span>
    </span>
  );
}
