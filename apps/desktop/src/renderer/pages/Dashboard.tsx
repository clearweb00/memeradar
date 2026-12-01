import { useState } from 'react';
import type { WalletOverview } from '@memeradar/shared';
import { api, type LiveState } from '../api';
import { fmtAmount, fmtEur, fmtPrice, fmtTime, fmtUsd, shortAddr } from '../format';

const LATER = 'Verfügbar ab Meilenstein M2 (Paper-Trading)';

export function Dashboard({ live, goToSettings }: { live: LiveState; goToSettings: () => void }) {
  const w = live.mainWallet;
  const hasWallet = Boolean(live.settings?.mainWalletAddress);

  return (
    <div className="stack">
      <section className="card row between">
        <div>
          <div className="label">Bot-Steuerung</div>
          <div className="muted small">Modus PAPER ist Standard. LIVE erst nach bestandenem Freigabe-Gate.</div>
        </div>
        <div className="row gap">
          <button className="btn" disabled title={LATER}>Start</button>
          <button className="btn" disabled title={LATER}>Pause</button>
          <button className="btn" disabled title={LATER}>Stopp</button>
          <button className="btn btn-danger" disabled title="Verfügbar ab M4">Not-Aus</button>
        </div>
      </section>

      <div className="grid kpis">
        <Kpi label="Hauptwallet (read-only)" value={w ? `${fmtAmount(w.sol.ui)} SOL` : '–'} sub={w ? `${fmtUsd(w.totals.usd)} · ${fmtEur(w.totals.eur)}` : hasWallet ? 'lädt …' : 'nicht hinterlegt'} />
        <Kpi label="Bot-Wallet" value="–" sub="Einrichtung ab M4" />
        <Kpi label="Gesamtwert" value={w ? fmtEur(w.totals.eur) : '–'} sub={w ? fmtUsd(w.totals.usd) : ''} />
        <Kpi label="PnL heute / gesamt" value="– / –" sub="ab M2 (Paper)" />
      </div>

      {!hasWallet ? (
        <section className="card cta">
          <h2>Hauptwallet hinterlegen</h2>
          <p className="muted">
            Trage die <strong>öffentliche Adresse</strong> deiner Hauptwallet (z. B. Exodus, Trust) ein, um SOL- und
            Token-Bestände anzuzeigen. MemeRadar fragt niemals nach Seed Phrase oder Private Key der Hauptwallet.
          </p>
          <button className="btn btn-primary" onClick={goToSettings}>Zu den Einstellungen</button>
        </section>
      ) : (
        <WalletCard overview={w} />
      )}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <section className="card kpi">
      <div className="label">{label}</div>
      <div className="kpi-value">{value}</div>
      <div className="muted small">{sub}</div>
    </section>
  );
}

function WalletCard({ overview }: { overview: WalletOverview | null }) {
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
        <h2>Hauptwallet</h2>
        <p className="muted">Bestände werden geladen …</p>
      </section>
    );
  }

  return (
    <section className="card">
      <div className="row between">
        <div>
          <h2>Hauptwallet</h2>
          <button className="link mono" onClick={() => void window.memeradar.openExternal(`https://solscan.io/account/${overview.address}`)}>
            {shortAddr(overview.address)} ↗
          </button>
        </div>
        <div className="row gap">
          <span className="muted small">Stand {fmtTime(overview.updatedAt)} · {overview.rpcEndpoint}</span>
          <button className="btn" onClick={() => void refresh()} disabled={busy}>{busy ? 'Aktualisiere …' : 'Aktualisieren'}</button>
        </div>
      </div>

      {error && <div className="alert alert-bad">{error}</div>}
      {overview.warnings.map((m) => (
        <div key={m} className="alert">{m}</div>
      ))}

      <table className="table">
        <thead>
          <tr>
            <th>Token</th>
            <th className="num">Menge</th>
            <th className="num">Preis</th>
            <th className="num">Wert USD</th>
            <th className="num">Wert EUR</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>SOL</strong> <span className="muted small">Solana</span></td>
            <td className="num">{fmtAmount(overview.sol.ui)}</td>
            <td className="num">{fmtPrice(overview.prices.solUsd)}</td>
            <td className="num">{fmtUsd(overview.sol.usdValue)}</td>
            <td className="num">{fmtEur(overview.sol.eurValue)}</td>
          </tr>
          {overview.tokens.map((t) => (
            <tr key={t.mint}>
              <td>
                <button className="link" title={t.mint} onClick={() => void window.memeradar.openExternal(`https://solscan.io/token/${t.mint}`)}>
                  <strong>{t.symbol ?? shortAddr(t.mint)}</strong>
                </button>{' '}
                {t.verified && <span className="tag-ok" title="Von Jupiter verifiziert">✓</span>}{' '}
                <span className="muted small">{t.name ?? ''}</span>
              </td>
              <td className="num">{fmtAmount(t.uiAmount)}</td>
              <td className="num">{fmtPrice(t.usdPrice)}</td>
              <td className="num">{fmtUsd(t.usdValue)}</td>
              <td className="num">{fmtEur(t.eurValue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        EUR umgerechnet mit EZB-Referenzkurs{overview.prices.fxDate ? ` vom ${overview.prices.fxDate}` : ''}
        {overview.prices.usdPerEur ? ` (1 EUR = ${overview.prices.usdPerEur} USD)` : ''}. Preise: Jupiter Price API.
      </p>
    </section>
  );
}
