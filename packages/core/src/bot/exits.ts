/**
 * Exit rules (pure). All thresholds are NET: the estimated cost of selling
 * (fees + impact) is deducted from the mark before comparing with the cost
 * basis, which itself already contains the buy-side costs.
 *
 * Priority: liquidity emergency > stale data > stop-loss > TP1 > trailing >
 * time stop > max hold.
 */
import type { StrategyConfig } from './strategy.js';

export interface PositionState {
  /** Cost basis per token incl. buy-side fees (SOL). */
  entryPriceSol: number;
  qtyOpen: number;
  highPriceSol: number;
  lastHighAt: number;
  openedAt: number;
  tp1Done: boolean;
  entryLiquidityUsd: number | null;
}

export interface MarketMark {
  priceSol: number | null;
  at: number | null;
  liquidityUsd: number | null;
}

export type ExitKind = 'liquidity' | 'stale' | 'stop' | 'tp1' | 'trailing' | 'time' | 'maxHold';

export interface ExitDecision {
  kind: ExitKind;
  /** Fraction of the OPEN quantity to sell (0..1]. */
  fraction: number;
  reason: string;
}

export const netRatio = (markSol: number, p: PositionState, exitCostPct: number) =>
  (markSol * (1 - exitCostPct / 100)) / p.entryPriceSol;

/** Price levels for display (gross mark prices that trigger stop / TP1). */
export function exitLevels(p: PositionState, exits: StrategyConfig['exits'], exitCostPct: number) {
  const k = 1 - exitCostPct / 100;
  const stopRatio = p.tp1Done ? 1 : 1 + exits.stopLossPct / 100;
  const trail = p.highPriceSol * (1 - exits.trailingPct / 100);
  const stopFromRatio = (p.entryPriceSol * stopRatio) / k;
  return {
    stopPriceSol: p.tp1Done ? Math.max(stopFromRatio, trail) : stopFromRatio,
    tp1PriceSol: p.tp1Done ? null : (p.entryPriceSol * exits.tp1Multiple) / k,
  };
}

const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)} %`;

export function evaluateExit(
  p: PositionState,
  m: MarketMark,
  exits: StrategyConfig['exits'],
  exitCostPct: number,
  now: number,
): ExitDecision | null {
  if (p.qtyOpen <= 0) return null;

  if (m.liquidityUsd !== null && p.entryLiquidityUsd && p.entryLiquidityUsd > 0) {
    const drop = (1 - m.liquidityUsd / p.entryLiquidityUsd) * 100;
    if (drop >= exits.liquidityDropPct) {
      return { kind: 'liquidity', fraction: 1, reason: `Notausstieg: Liquidität −${drop.toFixed(0)} % seit Einstieg` };
    }
  }

  if (m.priceSol === null || m.at === null || (now - m.at) / 1000 > exits.staleDataSec) {
    const age = m.at === null ? '∞' : `${Math.round((now - m.at) / 1000)} s`;
    return { kind: 'stale', fraction: 1, reason: `Notausstieg: keine aktuellen Kursdaten (${age})` };
  }

  const ratio = netRatio(m.priceSol, p, exitCostPct);
  const pnl = (ratio - 1) * 100;

  const stopRatio = p.tp1Done ? 1 : 1 + exits.stopLossPct / 100;
  if (ratio <= stopRatio) {
    return {
      kind: 'stop',
      fraction: 1,
      reason: p.tp1Done ? `Break-even-Stop nach TP1 (${pct(pnl)})` : `Stop-Loss ${exits.stopLossPct} % (${pct(pnl)})`,
    };
  }

  if (!p.tp1Done && ratio >= exits.tp1Multiple) {
    return {
      kind: 'tp1',
      fraction: Math.min(1, exits.tp1SellPct / 100),
      reason: `Take-Profit ${exits.tp1Multiple}x: ${exits.tp1SellPct} % verkauft (${pct(pnl)})`,
    };
  }

  if (p.tp1Done && m.priceSol <= p.highPriceSol * (1 - exits.trailingPct / 100)) {
    const fromHigh = (m.priceSol / p.highPriceSol - 1) * 100;
    return { kind: 'trailing', fraction: 1, reason: `Trailing-Stop: ${fromHigh.toFixed(0)} % vom Hoch (${pct(pnl)})` };
  }

  if ((now - p.lastHighAt) / 60_000 >= exits.timeStopNoHighMin) {
    return { kind: 'time', fraction: 1, reason: `Time-Stop: ${exits.timeStopNoHighMin} Min ohne neues Hoch (${pct(pnl)})` };
  }

  if ((now - p.openedAt) / 60_000 >= exits.maxHoldMin) {
    return { kind: 'maxHold', fraction: 1, reason: `Max. Haltedauer ${exits.maxHoldMin} Min (${pct(pnl)})` };
  }
  return null;
}
