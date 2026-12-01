/**
 * PAPER execution: simulated fills that are as close to reality as possible.
 * - Every order must be a RiskGuard-approved, unused order (consume()).
 * - Simulated latency: the quote is taken AFTER the delay, so price moves count.
 * - Fill price from a real Jupiter quote (includes route fees and impact);
 *   fallback: constant-product model on the pool reserves.
 * - Network costs (fee + priority fee + tip) are charged per transaction.
 * - A configurable share of transactions fails (like on a congested chain).
 */
import type { DexPair } from '../market/dexscreener.js';
import { WSOL } from '../market/dexscreener.js';
import { NoRouteError, type JupiterDataClient } from '../market/jupiter.js';
import { Priority } from '../infra/rateLimiter.js';
import { ammSwapOut } from './costModel.js';
import type { ApprovedOrder, RiskGuard } from './risk.js';

export class SimulatedFailure extends Error {
  constructor() {
    super('Transaktion fehlgeschlagen (simuliert)');
    this.name = 'SimulatedFailure';
  }
}

export class NoPriceError extends Error {
  constructor() {
    super('Kein Preis verfügbar (weder Quote noch Pool-Daten)');
    this.name = 'NoPriceError';
  }
}

/** Fee assumption for the AMM fallback: DEX fee + aggregator fee for young tokens. */
export const AMM_FALLBACK_FEE_PCT = 1.75;
const LAMPORTS = 1e9;

export interface Fill {
  qty: number; // tokens (UI units)
  solAmount: number; // SOL spent (buy, incl. network) or received (sell, net of network)
  feeSol: number;
  source: 'jupiter-quote' | 'amm-model';
}

export interface PaperExecutorDeps {
  risk: RiskGuard;
  jupiter: JupiterDataClient;
  latencyMs: number;
  failRate: number;
  rng: () => number;
  sleep: (ms: number) => Promise<void>;
}

export class PaperExecutor {
  constructor(private readonly deps: PaperExecutorDeps) {}

  async buy(order: ApprovedOrder, ctx: { decimals: number; pair: DexPair | undefined; txCostSol: number }): Promise<Fill> {
    const intent = this.deps.risk.consume(order);
    if (intent.side !== 'buy') throw new Error('Expected a buy order');
    await this.deps.sleep(this.deps.latencyMs);
    if (this.deps.rng() < this.deps.failRate) throw new SimulatedFailure();

    const lamports = BigInt(Math.floor(intent.sizeSol * LAMPORTS));
    try {
      const q = await this.deps.jupiter.quote(WSOL, intent.mint, lamports, intent.slippageBps, Priority.Buy);
      const qty = Number(q.outAmount) / 10 ** ctx.decimals;
      return { qty, solAmount: intent.sizeSol + ctx.txCostSol, feeSol: (intent.sizeSol * q.feeBps) / 10_000 + ctx.txCostSol, source: 'jupiter-quote' };
    } catch (err) {
      if (!(err instanceof NoRouteError) && !(err instanceof Error && err.name === 'UpstreamError')) throw err;
    }
    const liq = ctx.pair?.liquidity;
    if (!liq?.quote || !liq.base) throw new NoPriceError();
    const qty = ammSwapOut(intent.sizeSol, liq.quote, liq.base, AMM_FALLBACK_FEE_PCT);
    return { qty, solAmount: intent.sizeSol + ctx.txCostSol, feeSol: (intent.sizeSol * AMM_FALLBACK_FEE_PCT) / 100 + ctx.txCostSol, source: 'amm-model' };
  }

  async sell(order: ApprovedOrder, ctx: { decimals: number; pair: DexPair | undefined; txCostSol: number }): Promise<Fill> {
    const intent = this.deps.risk.consume(order);
    if (intent.side !== 'sell') throw new Error('Expected a sell order');
    await this.deps.sleep(this.deps.latencyMs);
    if (this.deps.rng() < this.deps.failRate) throw new SimulatedFailure();

    const raw = BigInt(Math.floor(intent.qty * 10 ** ctx.decimals));
    try {
      const q = await this.deps.jupiter.quote(intent.mint, WSOL, raw, intent.slippageBps, Priority.Exit);
      const gross = Number(q.outAmount) / LAMPORTS;
      return { qty: intent.qty, solAmount: Math.max(0, gross - ctx.txCostSol), feeSol: (gross * q.feeBps) / 10_000 + ctx.txCostSol, source: 'jupiter-quote' };
    } catch (err) {
      if (!(err instanceof NoRouteError) && !(err instanceof Error && err.name === 'UpstreamError')) throw err;
    }
    const liq = ctx.pair?.liquidity;
    if (!liq?.quote || !liq.base) throw new NoPriceError();
    const gross = ammSwapOut(intent.qty, liq.base, liq.quote, AMM_FALLBACK_FEE_PCT);
    return { qty: intent.qty, solAmount: Math.max(0, gross - ctx.txCostSol), feeSol: (gross * AMM_FALLBACK_FEE_PCT) / 100 + ctx.txCostSol, source: 'amm-model' };
  }
}

/** Deterministic PRNG (mulberry32) for reproducible paper runs and tests. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
