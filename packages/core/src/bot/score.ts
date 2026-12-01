/**
 * Score 0–100 with a transparent breakdown. Each part is normalised to 0..1;
 * parts without data are excluded from the denominator (shown as "n/a"), so
 * missing optional data neither helps nor hurts. Manipulation-resistant
 * features (unique traders, holders, organic activity) carry most weight
 * (see PLAN.md §3: volume and raw buy/sell ratios are easy to fake).
 */
import type { ScorePart } from '@memeradar/shared';
import type { Features } from './features.js';
import type { StrategyConfig } from './strategy.js';

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export interface ScoreResult {
  total: number;
  parts: ScorePart[];
}

export function scoreFeatures(f: Features, cfg: StrategyConfig): ScoreResult {
  const w = cfg.score.weights;
  const raw: { id: string; label: string; weight: number; value: number | null }[] = [
    {
      id: 'uniqueTraders',
      label: 'Eindeutige Trader (5 Min)',
      weight: w.uniqueTraders,
      value: f.traders5m === null ? null : clamp01(f.traders5m / 150),
    },
    {
      id: 'holderGrowth',
      label: 'Holder-Wachstum (5 Min)',
      weight: w.holderGrowth,
      value: f.holderChange5mPct === null ? null : clamp01(f.holderChange5mPct / 5),
    },
    {
      id: 'organic',
      label: 'Organische Aktivität',
      weight: w.organic,
      value: f.organicScore === null ? null : clamp01(f.organicScore / 100),
    },
    {
      id: 'buyPressure',
      label: 'Kaufdruck (Netto-Käufer)',
      weight: w.buyPressure,
      value:
        f.netBuyers5m !== null && f.traders5m
          ? clamp01((f.netBuyers5m / f.traders5m + 1) / 2)
          : f.buys5m !== null && f.sells5m !== null && f.buys5m + f.sells5m > 0
            ? clamp01(f.buys5m / (f.buys5m + f.sells5m))
            : null,
    },
    {
      id: 'volumeAccel',
      label: 'Volumen-Beschleunigung',
      weight: w.volumeAccel,
      value: f.volumeChange5mPct === null ? null : clamp01(f.volumeChange5mPct / 200),
    },
    {
      id: 'depth',
      label: 'Markttiefe (Price Impact)',
      weight: w.depth,
      value: f.buyImpactPct === null ? null : clamp01(1 - f.buyImpactPct / 5),
    },
    // No verified smart-money watchlist yet (PLAN §3: only self-measured wallets count).
    { id: 'smartMoney', label: 'Smart Money (Watchlist)', weight: w.smartMoney, value: null },
  ];

  let num = 0;
  let den = 0;
  const parts: ScorePart[] = raw.map((p) => {
    const points = p.value === null ? 0 : p.value * p.weight;
    if (p.value !== null) {
      num += points;
      den += p.weight;
    }
    return { ...p, points };
  });
  const base = den > 0 ? (num / den) * 100 : 0;

  // Risk penalty (subtracted): concentration, serial launcher, RugCheck risk.
  const risks: number[] = [];
  if (f.top10Pct !== null) risks.push(clamp01((f.top10Pct - 10) / 30));
  if (f.devMints !== null) {
    const migRate = f.devMigrations !== null && f.devMints > 0 ? f.devMigrations / f.devMints : 0;
    // Many launches with a low graduation rate = launch farm.
    risks.push(f.devMints > 20 ? clamp01(1 - migRate * 10) : 0);
  }
  if (f.rugScore !== null) risks.push(clamp01(f.rugScore / 60));
  const risk = risks.length ? risks.reduce((s, r) => s + r, 0) / risks.length : null;
  const penalty = risk === null ? 0 : risk * w.riskPenalty;
  parts.push({ id: 'riskPenalty', label: 'Risiko-Abzug', weight: w.riskPenalty, value: risk, points: -penalty });

  const total = Math.max(0, Math.min(100, base - penalty));
  return { total: Math.round(total * 10) / 10, parts };
}
