/**
 * LIVE gate (PLAN.md §5.7). A strategy may trade real money only if its paper
 * record shows:
 *   1. >= 100 closed paper trades
 *   2. positive expectancy after costs
 *   3. max drawdown (closed-trade equity curve) <= 3 x daily loss limit
 * Bootstrap confidence intervals and walk-forward checks follow in M5.
 * Even after passing, the Mini-LIVE caps of the RiskGuard apply.
 */
export const GATE_MIN_TRADES = 100;

export interface GateResult {
  strategyId: string;
  name: string;
  passed: boolean;
  trades: number;
  required: number;
  expectancySol: number | null;
  maxDrawdownSol: number;
  drawdownLimitSol: number;
  reasons: string[];
}

export function maxDrawdown(pnls: number[]): number {
  let equity = 0;
  let peak = 0;
  let dd = 0;
  for (const p of pnls) {
    equity += p;
    peak = Math.max(peak, equity);
    dd = Math.max(dd, peak - equity);
  }
  return dd;
}

export function evaluateGate(strategyId: string, name: string, pnls: number[], dailyLossLimitSol: number): GateResult {
  const trades = pnls.length;
  const expectancy = trades > 0 ? pnls.reduce((a, b) => a + b, 0) / trades : null;
  const dd = maxDrawdown(pnls);
  const ddLimit = dailyLossLimitSol * 3;
  const reasons: string[] = [];
  if (trades < GATE_MIN_TRADES) reasons.push(`Erst ${trades} von ${GATE_MIN_TRADES} Paper-Trades abgeschlossen`);
  if (expectancy === null || expectancy <= 0) reasons.push('Expectancy nach Kosten nicht positiv');
  if (dd > ddLimit) reasons.push(`Max. Drawdown ${dd.toFixed(3)} SOL > ${ddLimit.toFixed(3)} SOL`);
  return {
    strategyId,
    name,
    passed: reasons.length === 0,
    trades,
    required: GATE_MIN_TRADES,
    expectancySol: expectancy,
    maxDrawdownSol: dd,
    drawdownLimitSol: ddLimit,
    reasons,
  };
}
