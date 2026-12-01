import { useState } from 'react';
import type { Position } from '@memeradar/shared';
import { api, type LiveState } from '../api';
import { Delta, TokenAvatar } from '../components/Widgets';
import { fmtAgo, fmtPriceSol, fmtSignedSol, fmtSol } from '../format';

export function PositionsPage({ live, openToken }: { live: LiveState; openToken: (mint: string) => void }) {
  const open = live.positions.filter((p) => p.status === 'open');
  const closed = live.positions.filter((p) => p.status === 'closed').slice(0, 50);
  const nameOf = (id: string) => live.bot?.strategies.find((s) => s.id === id)?.name ?? id;
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2>🎯 Offene Positionen ({open.length})</h2>
          <span className="small faint">📄 PAPER · Preise alle 10 s (DexScreener) · Exits laufen auch bei pausiertem Bot</span>
        </div>
        {open.length === 0 ? (
          <p className="muted">Keine offenen Positionen. Der Bot kauft nur, wenn alle Filter bestehen und der Score die Schwelle erreicht.</p>
        ) : (
          <PositionTable rows={open} nameOf={nameOf} withSell openToken={openToken} />
        )}
      </section>
      <section className="card">
        <div className="card-head">
          <h2>📦 Geschlossen (letzte {closed.length})</h2>
        </div>
        {closed.length === 0 ? <p className="muted">Noch keine abgeschlossenen Trades.</p> : <PositionTable rows={closed} nameOf={nameOf} openToken={openToken} />}
      </section>
    </div>
  );
}

function PositionTable({ rows, nameOf, withSell = false, openToken }: { rows: Position[]; nameOf: (id: string) => string; withSell?: boolean; openToken: (mint: string) => void }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Token</th>
          <th>Strategie</th>
          <th className="num">Einsatz</th>
          <th className="num">Einstieg</th>
          <th className="num">Aktuell</th>
          <th className="num">PnL</th>
          <th className="num">{withSell ? 'Stop / TP1' : 'Grund'}</th>
          <th className="num">{withSell ? 'Haltezeit' : 'Dauer'}</th>
          {withSell && <th />}
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <PositionRow key={p.id} p={p} strategy={nameOf(p.strategyId)} withSell={withSell} openToken={openToken} />
        ))}
      </tbody>
    </table>
  );
}

function PositionRow({ p, strategy, withSell, openToken }: { p: Position; strategy: string; withSell: boolean; openToken: (mint: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const sym = p.symbol ?? p.mint.slice(0, 4);
  const sell = async () => {
    setBusy(true);
    try {
      await api.sellPosition(p.id);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };
  const dur = p.closedAt ? Math.round((Date.parse(p.closedAt) - Date.parse(p.openedAt)) / 60_000) : null;
  return (
    <tr>
      <td>
        <div className="tok">
          <TokenAvatar symbol={sym} />
          <div>
            <button className="link" title="Chart & Details" onClick={() => openToken(p.mint)}>
              <strong>${sym}</strong>
            </button>
            <div className="small faint">{p.tp1Done ? '½ verkauft (TP1) · Trailing aktiv' : p.entryReason ?? ''}</div>
          </div>
        </div>
      </td>
      <td>{strategy}</td>
      <td className="num">{fmtSol(p.costSol)}</td>
      <td className="num">{fmtPriceSol(p.entryPriceSol)}</td>
      <td className="num">{p.status === 'open' ? fmtPriceSol(p.lastPriceSol) : '–'}</td>
      <td className="num">
        <Delta pct={p.pnlPct} />
        <div className="small muted">{fmtSignedSol(p.pnlSol)}</div>
      </td>
      <td className="num small">
        {withSell ? (
          <>
            <span title="Stop (netto nach Kosten)">🛑 {fmtPriceSol(p.stopPriceSol)}</span>
            <br />
            <span title="Take-Profit 1">🎯 {p.tp1PriceSol ? fmtPriceSol(p.tp1PriceSol) : 'erledigt'}</span>
          </>
        ) : (
          <span className="reason">{p.exitReason ?? '–'}</span>
        )}
      </td>
      <td className="num small muted">{withSell ? fmtAgo(p.openedAt) : dur !== null ? `${dur} Min` : '–'}</td>
      {withSell && (
        <td className="num">
          {confirm ? (
            <span className="row gap">
              <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void sell()}>{busy ? '…' : 'Ja, verkaufen'}</button>
              <button className="btn btn-sm" onClick={() => setConfirm(false)}>Abbrechen</button>
            </span>
          ) : (
            <button className="btn btn-sm" onClick={() => setConfirm(true)}>💸 Jetzt verkaufen</button>
          )}
        </td>
      )}
    </tr>
  );
}
