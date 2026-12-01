import { useMemo, useState } from 'react';
import type { Candidate } from '@memeradar/shared';
import type { LiveState } from '../api';
import { TokenAvatar } from '../components/Widgets';
import { fmtAgo, fmtClock } from '../format';

const STATUS: Record<Candidate['status'], { label: string; cls: string; icon: string }> = {
  observing: { label: 'Beobachtet', cls: 'st-obs', icon: '👀' },
  bought: { label: 'Gekauft', cls: 'st-buy', icon: '🚀' },
  rejected: { label: 'Verworfen', cls: 'st-rej', icon: '🗑️' },
  expired: { label: 'Abgelaufen', cls: 'st-exp', icon: '⌛' },
};

type Filter = 'all' | Candidate['status'];

const STAGE: Record<string, string> = {
  cheap: 'Basis-Checks (gratis Daten)',
  deep: 'Tiefen-Check (RugCheck)',
  quote: 'Quote-Check (Jupiter)',
  costs: 'Kostenprüfung',
  risk: 'RiskGuard',
  execution: 'Ausführung',
  paused: 'Signal – Bot pausiert',
  window: 'Beobachtungsfenster',
  bought: 'Gekauft',
};

const FEATURE_LABELS: Record<string, string> = {
  launchpad: 'Launchpad',
  sinceGraduationMin: 'Min seit Graduation',
  graduationMin: 'Min bis Graduation',
  liquidityUsd: 'Liquidität ($)',
  top10Pct: 'Top-10-Anteil (%)',
  devPct: 'Dev-Anteil (%)',
  insiderPct: 'Insider (%)',
  traders5m: 'Trader (5 Min)',
  netBuyers5m: 'Netto-Käufer (5 Min)',
  organicScore: 'Organic Score',
  holderCount: 'Holder',
  holderChange5mPct: 'Holder-Δ 5 Min (%)',
  priceChange5mPct: 'Kurs-Δ 5 Min (%)',
  rugScore: 'RugCheck-Risiko',
  devMints: 'Dev-Launches gesamt',
  buyImpactPct: 'Impact Kauf (%)',
  sellImpactPct: 'Impact Verkauf (%)',
  roundTripLossPct: 'Roundtrip-Verlust (%)',
  dexId: 'DEX',
  mcapUsd: 'Market Cap ($)',
};

export function ScannerPage({ live, onStart, openToken }: { live: LiveState; onStart: () => void; openToken: (mint: string) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [strategy, setStrategy] = useState<string>('all');
  const [open, setOpen] = useState<number | null>(null);
  const strategies = live.bot?.strategies ?? [];
  const nameOf = (id: string) => strategies.find((s) => s.id === id)?.name ?? id;

  const rows = useMemo(
    () =>
      live.candidates
        .filter((c) => (filter === 'all' || c.status === filter) && (strategy === 'all' || c.strategyId === strategy))
        .sort((a, b) => b.id - a.id)
        .slice(0, 150),
    [live.candidates, filter, strategy],
  );
  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const c of live.candidates) m[c.status] = (m[c.status] ?? 0) + 1;
    return m;
  }, [live.candidates]);

  if (live.bot?.state === 'stopped' && live.candidates.length === 0) {
    return (
      <section className="card card-glow cta">
        <div className="big">🔭</div>
        <h1>Scanner schläft</h1>
        <p className="muted">Starte den Bot (PAPER), dann erscheinen hier neue Tokens mit Filter-Ergebnissen und Score.</p>
        <button className="btn btn-primary" onClick={onStart}>🚀 Bot im Paper-Modus starten</button>
      </section>
    );
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="row between" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="seg">
            {(['all', 'observing', 'bought', 'rejected', 'expired'] as Filter[]).map((f) => (
              <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                {f === 'all' ? `Alle (${live.candidates.length})` : `${STATUS[f].icon} ${STATUS[f].label} (${counts[f] ?? 0})`}
              </button>
            ))}
          </div>
          <div className="seg">
            <button className={strategy === 'all' ? 'on' : ''} onClick={() => setStrategy('all')}>Alle Strategien</button>
            {strategies.filter((s) => s.enabled).map((s) => (
              <button key={s.id} className={strategy === s.id ? 'on' : ''} onClick={() => setStrategy(s.id)}>{s.name}</button>
            ))}
          </div>
        </div>
        <SourceChips live={live} />
      </section>

      <section className="card">
        {rows.length === 0 ? (
          <p className="muted">Noch keine Kandidaten in dieser Ansicht. Discovery läuft jede Minute 🛰️</p>
        ) : (
          <table className="table cand-table">
            <thead>
              <tr>
                <th>Token</th>
                <th>Strategie</th>
                <th>Status</th>
                <th className="num">Score</th>
                <th>Grund / Stufe</th>
                <th className="num">Zeit</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <CandidateRow key={c.id} c={c} strategyName={nameOf(c.strategyId)} open={open === c.id} toggle={() => setOpen(open === c.id ? null : c.id)} openToken={openToken} />
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function SourceChips({ live }: { live: LiveState }) {
  const sources = live.bot?.sources ?? {};
  const names: Record<string, string> = {
    pumpportal: 'PumpPortal-Stream',
    jupiter: 'Jupiter Discovery',
    dexscreener: 'DexScreener',
    rugcheck: 'RugCheck',
    jupiterQuotes: 'Jupiter Quotes',
  };
  const entries = Object.entries(sources);
  if (entries.length === 0) return null;
  return (
    <div className="notes" style={{ marginTop: 10 }}>
      {entries.map(([k, v]) => (
        <span key={k} className="note" title={v.detail}>
          {v.ok ? '🟢' : '🟠'} {names[k] ?? k}: {v.detail.slice(0, 60)}
        </span>
      ))}
    </div>
  );
}

function ScoreBar({ score, threshold }: { score: number | null; threshold?: number }) {
  if (score === null) return <span className="muted">–</span>;
  return (
    <span className="scorebar" title={threshold ? `Schwelle ${threshold}` : undefined}>
      <span className="scorebar-track">
        <i style={{ width: `${Math.max(2, Math.min(100, score))}%` }} />
        {threshold !== undefined && <b style={{ left: `${threshold}%` }} />}
      </span>
      <span className="scorebar-num">{Math.round(score)}</span>
    </span>
  );
}

function CandidateRow({ c, strategyName, open, toggle, openToken }: { c: Candidate; strategyName: string; open: boolean; toggle: () => void; openToken: (mint: string) => void }) {
  const st = STATUS[c.status];
  const sym = c.symbol ?? c.mint.slice(0, 4);
  return (
    <>
      <tr className="clickable" onClick={toggle}>
        <td>
          <div className="tok">
            <TokenAvatar symbol={sym} />
            <div>
              <strong>${sym}</strong>
              <div className="small faint">{c.name ?? ''} · {c.source === 'migration' ? 'frisch migriert' : c.source === 'trending' ? 'Trending' : 'Bonding Curve'}</div>
            </div>
          </div>
        </td>
        <td>{strategyName}</td>
        <td><span className={`status ${st.cls}`}>{st.icon} {st.label}</span></td>
        <td className="num"><ScoreBar score={c.score} /></td>
        <td className="reason">{c.reason ?? (c.stage ? `${STAGE[c.stage] ?? c.stage} …` : 'wartet auf Daten …')}</td>
        <td className="num small muted" title={c.createdAt}>{fmtClock(c.createdAt)} · vor {fmtAgo(c.createdAt)}</td>
      </tr>
      {open && (
        <tr className="detail-row">
          <td colSpan={6}>
            <div className="detail-grid">
              <div>
                <div className="label">🛡️ Filter</div>
                {c.filters.length === 0 ? (
                  <p className="muted small">Noch keine Daten.</p>
                ) : (
                  <ul className="checks">
                    {c.filters.map((f) => (
                      <li key={f.id} className={`chk-${f.status}`}>
                        <span className="chk-icon">{f.status === 'pass' ? '✓' : f.status === 'fail' ? '✗' : '–'}</span>
                        <span>{f.label}</span>
                        <span className="muted small">{f.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <div className="label">📊 Score-Aufschlüsselung</div>
                <ul className="checks">
                  {c.scoreParts.map((p) => (
                    <li key={p.id}>
                      <span className="chk-icon">{p.value === null ? '·' : p.points < 0 ? '−' : '+'}</span>
                      <span>{p.label}</span>
                      <span className="muted small">
                        {p.value === null ? 'n/a' : `${p.points >= 0 ? '+' : ''}${p.points.toFixed(1)} / ${p.weight}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="label">🔬 Features</div>
                <dl className="feats">
                  {Object.entries(c.features)
                    .filter(([, v]) => v !== null)
                    .map(([k, v]) => (
                      <div key={k}>
                        <dt>{FEATURE_LABELS[k] ?? k}</dt>
                        <dd>{typeof v === 'number' ? v.toLocaleString('de-DE', { maximumFractionDigits: 2 }) : String(v)}</dd>
                      </div>
                    ))}
                </dl>
                <button className="btn btn-primary btn-sm" onClick={() => openToken(c.mint)}>🕯️ Chart &amp; Details</button>{' '}
                <button className="link small" onClick={() => void window.memeradar.openExternal(`https://dexscreener.com/solana/${c.mint}`)}>DexScreener ↗</button>{' · '}
                <button className="link small" onClick={() => void window.memeradar.openExternal(`https://rugcheck.xyz/tokens/${c.mint}`)}>RugCheck ↗</button>{' · '}
                <button className="link small" onClick={() => void window.memeradar.openExternal(`https://solscan.io/token/${c.mint}`)}>Solscan ↗</button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
