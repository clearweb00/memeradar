/**
 * Token detail overlay: chart, safety checks, score breakdown, holders,
 * liquidity and this token's positions/trades.
 */
import { useEffect, useState } from 'react';
import type { TokenDetail as Detail } from '@memeradar/shared';
import { api } from '../api';
import { fmtClock, fmtPrice, fmtPriceSol, fmtSignedSol, fmtSol, fmtUsd, shortAddr } from '../format';
import { CandleChart } from './CandleChart';
import { Delta, TokenAvatar } from './Widgets';

export function TokenDetailModal({ mint, onClose }: { mint: string; onClose: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .tokenDetail(mint)
        .then((x) => alive && setD(x))
        .catch((e: unknown) => alive && setErr(e instanceof Error ? e.message : 'Fehler'));
    void load();
    const t = setInterval(load, 30_000);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [mint, onClose]);

  const sym = d?.symbol ?? mint.slice(0, 4);
  const latest = d?.candidates[0];
  const open = (url: string) => void window.memeradar.openExternal(url);

  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Token ${sym}`}>
        <div className="modal-head">
          <div className="tok">
            <TokenAvatar symbol={sym} />
            <div>
              <h1 style={{ fontSize: 20 }}>${sym} <span className="muted small">{d?.name ?? ''}</span></h1>
              <div className="small faint mono">
                {shortAddr(mint)} ·{' '}
                <button className="link small" onClick={() => void navigator.clipboard?.writeText(mint)}>Adresse kopieren</button>
              </div>
            </div>
          </div>
          <div className="row gap">
            <button className="btn btn-sm" onClick={() => open(`https://dexscreener.com/solana/${mint}`)}>DexScreener ↗</button>
            <button className="btn btn-sm" onClick={() => open(`https://rugcheck.xyz/tokens/${mint}`)}>RugCheck ↗</button>
            <button className="btn btn-sm" onClick={() => open(`https://solscan.io/token/${mint}`)}>Solscan ↗</button>
            <button className="btn btn-sm" onClick={onClose} aria-label="Schließen">✕</button>
          </div>
        </div>

        {err && <div className="alert alert-bad">{err}</div>}

        <div className="grid kpi4">
          <Mini label="Preis" value={d ? `${fmtPriceSol(d.priceSol)} SOL` : '…'} sub={d ? fmtPrice(d.priceUsd) : ''} />
          <Mini label="Liquidität" value={d ? fmtUsd(d.liquidityUsd) : '…'} sub={d?.dexId ?? ''} />
          <Mini label="Market Cap" value={d ? fmtUsd(d.mcapUsd) : '…'} sub="FDV laut DexScreener" />
          <Mini label="Letzter Score" value={latest?.score != null ? `${Math.round(latest.score)}/100` : '–'} sub={latest ? `${latest.strategyId} · ${latest.status}` : 'nicht bewertet'} />
        </div>

        <section className="card" style={{ marginTop: 14 }}>
          <CandleChart mint={mint} />
        </section>

        <div className="grid grid-2" style={{ marginTop: 14 }}>
          <section className="card">
            <h2>🛡️ Sicherheitschecks</h2>
            {!latest || latest.filters.length === 0 ? (
              <p className="muted small">Dieser Token wurde vom Bot noch nicht geprüft.</p>
            ) : (
              <ul className="checks">
                {latest.filters.map((f) => (
                  <li key={f.id} className={`chk-${f.status}`}>
                    <span className="chk-icon">{f.status === 'pass' ? '✓' : f.status === 'fail' ? '✗' : '–'}</span>
                    <span>{f.label}</span>
                    <span className="muted small">{f.detail}</span>
                  </li>
                ))}
              </ul>
            )}
            {latest && latest.scoreParts.length > 0 && (
              <>
                <h2 style={{ marginTop: 16 }}>📊 Score-Aufschlüsselung</h2>
                <ul className="checks">
                  {latest.scoreParts.map((p) => (
                    <li key={p.id}>
                      <span className="chk-icon">{p.value === null ? '·' : p.points < 0 ? '−' : '+'}</span>
                      <span>{p.label}</span>
                      <span className="muted small">{p.value === null ? 'n/a' : `${p.points >= 0 ? '+' : ''}${p.points.toFixed(1)} / ${p.weight}`}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
          <section className="card">
            <h2>👥 Top-Holder (ohne Pool)</h2>
            {d?.holders ? (
              <div className="holders">
                {d.holders.map((h) => (
                  <div key={h.address} className="holder-row" title={h.owner ?? h.address}>
                    <span className="mono small">{shortAddr(h.owner ?? h.address)}</span>
                    <span className="ranked-track">
                      <i style={{ width: `${Math.min(100, h.pct * 3)}%`, background: h.insider ? '#e0529c' : undefined }} />
                    </span>
                    <span className="small">{h.pct.toFixed(2)} %{h.insider ? ' · Insider' : ''}</span>
                  </div>
                ))}
                <p className="small faint">Balken: Anteil am Supply (×3 skaliert). Pink = von RugCheck als Insider markiert.</p>
              </div>
            ) : (
              <p className="muted small">{d?.holdersNote ?? 'Lädt …'}</p>
            )}
            <h2 style={{ marginTop: 16 }}>🎯 Positionen &amp; Trades</h2>
            {d && d.trades.length === 0 ? (
              <p className="muted small">Keine Trades mit diesem Token.</p>
            ) : (
              <table className="table compact">
                <tbody>
                  {d?.trades.map((t) => (
                    <tr key={t.id}>
                      <td className="small">{fmtClock(t.ts)}</td>
                      <td>{t.side === 'buy' ? '🟢 Kauf' : '🔴 Verkauf'}</td>
                      <td className="num">{fmtSol(t.solAmount)}</td>
                      <td className="num">{t.side === 'sell' ? <Delta pct={t.pnlPct} /> : ''}</td>
                      <td className="reason">{t.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {d?.positions.filter((p) => p.status === 'open').map((p) => (
              <div key={p.id} className="alert" style={{ marginTop: 8 }}>
                Offen ({p.strategyId}): {fmtSol(p.costSol)} → PnL <Delta pct={p.pnlPct} /> ({fmtSignedSol(p.pnlSol)})
              </div>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}

function Mini({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="card tile">
      <div className="label">{label}</div>
      <div className="value" style={{ fontSize: 18 }}>{value}</div>
      <div className="sub">{sub}</div>
    </div>
  );
}
