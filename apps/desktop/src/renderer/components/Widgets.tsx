import type { TokenHolding, WalletOverview } from '@memeradar/shared';
import { avatarColor, fmtEur, fmtEurShort, fmtPct, fmtPrice, inkOn, SERIES, SERIES_OTHER } from '../format';

/** Signed change with ▲/▼ icon + text (never color alone). */
export function Delta({ pct, pill = false }: { pct: number | null | undefined; pill?: boolean }) {
  if (pct == null) return <span className="delta flat">–</span>;
  const dir = pct > 0.005 ? 'up' : pct < -0.005 ? 'down' : 'flat';
  const icon = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '■';
  return (
    <span className={`delta ${dir}${pill ? ' delta-pill' : ''}`} aria-label={`${dir === 'up' ? 'plus' : dir === 'down' ? 'minus' : ''} ${fmtPct(Math.abs(pct))}`}>
      {icon} {fmtPct(pct)}
    </span>
  );
}

export function TokenAvatar({ symbol }: { symbol: string }) {
  const bg = avatarColor(symbol);
  return (
    <span className="avatar" style={{ background: bg }} aria-hidden>
      {symbol.replace(/^\$/, '').slice(0, 3).toUpperCase()}
    </span>
  );
}

export const tokenLabel = (t: TokenHolding) => t.symbol ?? `${t.mint.slice(0, 4)}…`;

interface Part {
  key: string;
  name: string;
  eur: number;
  color: string;
}

/** Up to 5 named parts (SOL + top tokens) + "Andere". Pure, so it is unit-testable. */
export function allocationParts(o: WalletOverview): Part[] {
  const items: { key: string; name: string; eur: number }[] = [];
  if (o.sol.eurValue && o.sol.eurValue > 0) items.push({ key: 'SOL', name: 'SOL', eur: o.sol.eurValue });
  for (const t of o.tokens) if (t.eurValue && t.eurValue > 0) items.push({ key: t.mint, name: tokenLabel(t), eur: t.eurValue });
  items.sort((a, b) => b.eur - a.eur);
  const head = items.slice(0, SERIES.length);
  const rest = items.slice(SERIES.length).reduce((s, i) => s + i.eur, 0);
  // Colors follow the entity's slot in this ordered list (SOL first when it leads).
  const parts: Part[] = head.map((p, i) => ({ ...p, color: SERIES[i]! }));
  if (rest > 0) parts.push({ key: 'other', name: 'Andere', eur: rest, color: SERIES_OTHER });
  return parts;
}

/** Tall segmented bar (≤ 6 parts) + legend. Values also in the holdings table below. */
export function AllocationBar({ overview }: { overview: WalletOverview }) {
  const parts = allocationParts(overview);
  const total = parts.reduce((s, p) => s + p.eur, 0);
  if (total <= 0) return <p className="muted">Noch keine bewerteten Bestände.</p>;
  return (
    <div>
      <div className="alloc-bar" role="img" aria-label={parts.map((p) => `${p.name} ${Math.round((p.eur / total) * 100)} %`).join(', ')}>
        {parts.map((p) => {
          const share = p.eur / total;
          const label = `${Math.round(share * 100)} %`;
          const fits = share >= 0.07; // ~ room for "12 %" with padding at card width
          return (
            <div
              key={p.key}
              className="alloc-seg"
              style={{ width: `${share * 100}%`, background: p.color, color: inkOn(p.color) }}
              title={`${p.name}: ${fmtEur(p.eur)} (${label})`}
            >
              {fits ? label : null}
            </div>
          );
        })}
      </div>
      <div className="legend">
        {parts.map((p) => (
          <div key={p.key} className="legend-item">
            <span className="sw" style={{ background: p.color }} />
            <span className="name">{p.name}</span>
            <span className="amt">{fmtEurShort(p.eur)}</span>
          </div>
        ))}
      </div>
      <RankedHoldings overview={overview} />
    </div>
  );
}

/** Ranked horizontal bars of the largest token positions (excl. SOL), one hue, largest first. */
function RankedHoldings({ overview }: { overview: WalletOverview }) {
  const rows = overview.tokens.filter((t) => (t.eurValue ?? 0) > 0).slice(0, 6);
  if (rows.length === 0) return null;
  const max = rows[0]!.eurValue!;
  return (
    <div className="ranked">
      <div className="small faint" style={{ margin: '16px 0 8px' }}>🏆 Größte Token-Positionen (ohne SOL)</div>
      {rows.map((t) => (
        <div key={t.mint} className="ranked-row">
          <span className="ranked-name">{tokenLabel(t)}</span>
          <span className="ranked-track">
            <i style={{ width: `${Math.max(1, (t.eurValue! / max) * 100)}%` }} />
          </span>
          <span className="ranked-val">{fmtEurShort(t.eurValue)}</span>
        </div>
      ))}
    </div>
  );
}

/** Biggest 24 h movers among holdings worth at least 1 €. */
export function Movers({ overview }: { overview: WalletOverview }) {
  const rows = [
    ...(overview.sol.change24hPct !== null && (overview.sol.eurValue ?? 0) >= 1
      ? [{ key: 'SOL', name: 'SOL', price: overview.prices.solUsd, pct: overview.sol.change24hPct, eur: overview.sol.eurValue }]
      : []),
    ...overview.tokens
      .filter((t) => t.change24hPct !== null && (t.eurValue ?? 0) >= 1)
      .map((t) => ({ key: t.mint, name: tokenLabel(t), price: t.usdPrice, pct: t.change24hPct, eur: t.eurValue })),
  ]
    .sort((a, b) => Math.abs(b.pct!) - Math.abs(a.pct!))
    .slice(0, 5);
  if (rows.length === 0) return <p className="muted">Keine 24h-Daten für deine Bestände.</p>;
  return (
    <div className="movers">
      {rows.map((r) => (
        <div key={r.key} className="mover">
          <TokenAvatar symbol={r.name} />
          <div>
            <div className="nm">{r.name}</div>
            <div className="sub">
              {fmtPrice(r.price)} · Bestand {fmtEurShort(r.eur)}
            </div>
          </div>
          <Delta pct={r.pct} pill />
        </div>
      ))}
    </div>
  );
}

/** Scrolling price ticker of SOL + holdings (pauses on hover, off with reduced motion). */
export function Ticker({ overview }: { overview: WalletOverview | null }) {
  if (!overview) return null;
  const items = [
    { key: 'SOL', sym: 'SOL', price: overview.prices.solUsd, pct: overview.sol.change24hPct },
    ...overview.tokens
      .filter((t) => t.usdPrice !== null && (t.eurValue ?? 0) >= 1)
      .slice(0, 12)
      .map((t) => ({ key: t.mint, sym: tokenLabel(t), price: t.usdPrice, pct: t.change24hPct })),
  ];
  const row = items.map((i) => (
    <span key={i.key} className="ticker-item">
      <b>${i.sym.replace(/^\$/, '')}</b>
      {fmtPrice(i.price)} <Delta pct={i.pct} />
    </span>
  ));
  return (
    <div className="ticker" aria-label="Kursticker">
      <div className="ticker-track">
        {row}
        <span aria-hidden style={{ display: 'contents' }}>{row}</span>
      </div>
    </div>
  );
}
