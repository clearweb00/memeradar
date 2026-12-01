/**
 * Strategy parameters. ALL values are hypotheses to be tested in paper mode
 * (see PLAN.md §3/§5). Several configurations run side by side as a tournament.
 */
import { z } from 'zod';

export const StrategyConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  universe: z.enum(['migrated', 'trending', 'curve']),
  /** Observation window after discovery (migrated: after graduation). */
  observe: z.object({ minSec: z.number().min(0), maxSec: z.number().min(30) }),
  /** Only consider tokens whose graduation/creation is at most this old when first seen. */
  maxAgeMin: z.number().min(1),
  filters: z.object({
    minLiquidityUsd: z.number(),
    maxTop10Pct: z.number(),
    maxDevPct: z.number(),
    maxInsiderPct: z.number(),
    maxRugScore: z.number(), // RugCheck score_normalised (0-100, higher = riskier)
    minLpLockedPct: z.number(),
    maxSellImpactPct: z.number(),
    maxRoundTripLossPct: z.number(),
    maxPriceChange5mPct: z.number(), // parabolic guard
    maxRiseSinceSeenPct: z.number(),
    /** Graduation faster than this with fewer traders than below => likely bundled. */
    fastGraduationMin: z.number(),
    fastGraduationMinTraders: z.number(),
  }),
  score: z.object({
    threshold: z.number().min(0).max(100),
    weights: z.object({
      uniqueTraders: z.number(),
      holderGrowth: z.number(),
      organic: z.number(),
      buyPressure: z.number(),
      volumeAccel: z.number(),
      depth: z.number(),
      smartMoney: z.number(),
      riskPenalty: z.number(),
    }),
  }),
  sizing: z.object({
    budgetSol: z.number().positive(), // paper wallet start balance
    positionPct: z.number().min(0.1).max(5), // % of budget per trade
    minPositionSol: z.number().positive(),
    maxOpenPositions: z.number().int().min(1),
    maxExposurePct: z.number().min(1).max(100),
  }),
  exits: z.object({
    stopLossPct: z.number().max(0), // e.g. -30 (net, costs included)
    tp1Multiple: z.number().min(1.05),
    tp1SellPct: z.number().min(0).max(100),
    trailingPct: z.number().min(1).max(90),
    timeStopNoHighMin: z.number().min(1),
    maxHoldMin: z.number().min(1),
    liquidityDropPct: z.number().min(1).max(100),
    staleDataSec: z.number().min(10),
  }),
  costs: z.object({
    maxSlippageBps: z.number().int().min(10).max(5000),
    txCostSol: z.number().min(0), // base + priority fee + tip per transaction (estimate)
    minTpCostMultiple: z.number().min(1),
  }),
});
export type StrategyConfig = z.infer<typeof StrategyConfigSchema>;

const BASE: StrategyConfig = {
  id: 'basis',
  name: 'Basis',
  description: 'Startwerte aus dem Plan: frisch migrierte Tokens, 3–15 Min Beobachtung, SL −30 %, 50 % bei 2x, Trailing −25 %.',
  enabled: true,
  universe: 'migrated',
  observe: { minSec: 180, maxSec: 900 },
  maxAgeMin: 60,
  filters: {
    minLiquidityUsd: 20_000,
    maxTop10Pct: 30,
    maxDevPct: 5,
    maxInsiderPct: 20,
    maxRugScore: 30,
    minLpLockedPct: 95,
    maxSellImpactPct: 5,
    maxRoundTripLossPct: 8,
    maxPriceChange5mPct: 40,
    maxRiseSinceSeenPct: 100,
    fastGraduationMin: 5,
    fastGraduationMinTraders: 150,
  },
  score: {
    threshold: 60,
    weights: { uniqueTraders: 20, holderGrowth: 15, organic: 15, buyPressure: 10, volumeAccel: 10, depth: 10, smartMoney: 10, riskPenalty: 10 },
  },
  sizing: { budgetSol: 10, positionPct: 1, minPositionSol: 0.05, maxOpenPositions: 5, maxExposurePct: 10 },
  exits: {
    stopLossPct: -30,
    tp1Multiple: 2,
    tp1SellPct: 50,
    trailingPct: 25,
    timeStopNoHighMin: 20,
    maxHoldMin: 60,
    liquidityDropPct: 30,
    staleDataSec: 120,
  },
  costs: { maxSlippageBps: 300, txCostSol: 0.0002, minTpCostMultiple: 3 },
};

/** Default tournament: the plan's baseline plus two variants. */
export const DEFAULT_STRATEGIES: StrategyConfig[] = [
  BASE,
  {
    ...BASE,
    id: 'konservativ',
    name: 'Konservativ',
    description: 'Strengere Filter und höherer Score, engerer Stop (−20 %), kürzere Haltedauer.',
    filters: { ...BASE.filters, minLiquidityUsd: 40_000, maxTop10Pct: 25, maxRugScore: 20, maxSellImpactPct: 3 },
    score: { ...BASE.score, threshold: 70 },
    exits: { ...BASE.exits, stopLossPct: -20, timeStopNoHighMin: 15, maxHoldMin: 45 },
  },
  {
    ...BASE,
    id: 'trend',
    name: 'Trend',
    description: 'Trending-Tokens (Jupiter 5 Min), bis 24 h nach Graduation, Trailing −20 % nach 1,5x.',
    universe: 'trending',
    observe: { minSec: 60, maxSec: 600 },
    maxAgeMin: 24 * 60,
    exits: { ...BASE.exits, tp1Multiple: 1.5, trailingPct: 20 },
  },
  {
    ...BASE,
    id: 'curve-experiment',
    name: 'Curve (Experiment)',
    description: 'Bonding-Curve-Tokens kurz nach Launch. Nur zur Messung; laut Plan standardmäßig aus.',
    enabled: false,
    universe: 'curve',
    observe: { minSec: 60, maxSec: 300 },
    maxAgeMin: 15,
    filters: { ...BASE.filters, minLiquidityUsd: 5_000 },
  },
];

export function positionSizeSol(cfg: StrategyConfig, equitySol: number): number {
  return Math.max(cfg.sizing.minPositionSol, (equitySol * cfg.sizing.positionPct) / 100);
}
