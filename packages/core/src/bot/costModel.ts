/**
 * Cost model: everything a round trip costs, so that targets are net of costs.
 * Percentages are of the position size.
 */
export interface CostEstimate {
  /** Loss of an immediate buy+sell from quotes (fees + impact both ways), percent. */
  roundTripPct: number;
  /** Fixed network costs (2 transactions) relative to size, percent. */
  networkPct: number;
  totalPct: number;
}

export function estimateCosts(sizeSol: number, roundTripLossPct: number, txCostSol: number): CostEstimate {
  const networkPct = sizeSol > 0 ? ((2 * txCostSol) / sizeSol) * 100 : 100;
  const roundTripPct = Math.max(0, roundTripLossPct);
  return { roundTripPct, networkPct, totalPct: roundTripPct + networkPct };
}

/** True if the first take-profit covers costs at least `minMultiple` times. */
export function tpCoversCosts(tp1Multiple: number, costs: CostEstimate, minMultiple: number): boolean {
  const tpGainPct = (tp1Multiple - 1) * 100;
  return tpGainPct >= costs.totalPct * minMultiple;
}

/** Simple constant-product swap used when no quote is available (paper fallback). */
export function ammSwapOut(amountIn: number, reserveIn: number, reserveOut: number, feePct: number): number {
  if (amountIn <= 0 || reserveIn <= 0 || reserveOut <= 0) return 0;
  const inAfterFee = amountIn * (1 - feePct / 100);
  return (inAfterFee * reserveOut) / (reserveIn + inAfterFee);
}
