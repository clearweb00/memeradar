import { describe, expect, it } from 'vitest';
import { ammSwapOut, estimateCosts, tpCoversCosts } from '../src/bot/costModel.js';
import { evaluateExit, exitLevels, type MarketMark, type PositionState } from '../src/bot/exits.js';
import { buildFeatures, type Features } from '../src/bot/features.js';
import { firstFailure, runFilters } from '../src/bot/filters.js';
import { ApprovedOrder, DEFAULT_RISK_LIMITS, RiskGuard, type BuyIntent, type WalletView } from '../src/bot/risk.js';
import { scoreFeatures } from '../src/bot/score.js';
import { DEFAULT_STRATEGIES, positionSizeSol } from '../src/bot/strategy.js';
import { bestSolPairs, DexPairSchema } from '../src/market/dexscreener.js';
import { TokenInfoSchema } from '../src/market/jupiter.js';
import { RugReportSchema } from '../src/market/rugcheck.js';
import { fixture } from './helpers.js';

const CFG = DEFAULT_STRATEGIES[0]!;

/** A "good" token: everything passes. Tests override single fields. */
function goodFeatures(over: Partial<Features> = {}): Features {
  return {
    mint: 'Mint1111111111111111111111111111111111111111',
    symbol: 'GOOD',
    name: 'Good',
    launchpad: 'pump.fun',
    tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    ageMin: 30,
    sinceGraduationMin: 6,
    graduationMin: 25,
    mintAuthorityDisabled: true,
    freezeAuthorityDisabled: true,
    dangerousExtensions: false,
    top10Pct: 18,
    devPct: 1,
    insiderPct: 5,
    insiderNetworks: 0,
    devMints: 2,
    devMigrations: 1,
    rugged: false,
    blacklisted: false,
    rugScore: 10,
    rugDanger: false,
    lpLockedPct: null,
    dexId: 'pumpswap',
    pairAddress: 'Pair',
    liquidityUsd: 60_000,
    liquiditySol: 400,
    tokenReserve: 1e8,
    priceSol: 0.000004,
    priceUsd: 0.0003,
    mcapUsd: 300_000,
    buys5m: 300,
    sells5m: 200,
    traders5m: 180,
    netBuyers5m: 60,
    organicBuyers5m: 40,
    organicScore: 70,
    holderCount: 900,
    holderChange5mPct: 4,
    volumeChange5mPct: 150,
    priceChange5mPct: 12,
    priceChange1hPct: 30,
    riseSinceSeenPct: 10,
    buyImpactPct: 0.8,
    sellImpactPct: 0.9,
    roundTripLossPct: 3,
    sellQuoteOk: true,
    ...over,
  };
}

describe('filters', () => {
  const all = ['cheap', 'deep', 'quote'] as const;
  it('passes a clean token', () => {
    const r = runFilters(goodFeatures(), CFG, [...all]);
    expect(firstFailure(r)).toBeUndefined();
  });

  it.each([
    ['authorities', { mintAuthorityDisabled: false }],
    ['authorities', { freezeAuthorityDisabled: null }],
    ['liquidity', { liquidityUsd: 5_000 }],
    ['liquidity', { liquidityUsd: null }],
    ['parabolic', { priceChange5mPct: 55 }],
    ['parabolic', { riseSinceSeenPct: 150 }],
    ['fastGraduation', { graduationMin: 2, traders5m: 40 }],
    ['top10', { top10Pct: 45 }],
    ['top10', { top10Pct: null }],
    ['dev', { devPct: 12 }],
    ['insiders', { insiderPct: 35 }],
    ['extensions', { dangerousExtensions: true }],
    ['extensions', { dangerousExtensions: null, tokenProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }],
    ['rugcheck', { rugScore: 80 }],
    ['rugcheck', { rugDanger: true }],
    ['blacklist', { blacklisted: true }],
    ['blacklist', { rugged: true }],
    ['exitTest', { sellQuoteOk: false, sellImpactPct: null, roundTripLossPct: null }],
    ['exitTest', { sellImpactPct: 9 }],
    ['exitTest', { roundTripLossPct: 15 }],
  ] as [string, Partial<Features>][])('rejects via %s for %o', (id, over) => {
    const r = runFilters(goodFeatures(over), CFG, [...all]);
    expect(firstFailure(r)?.id).toBe(id);
  });

  it('skips optional checks without data instead of failing', () => {
    const r = runFilters(goodFeatures({ insiderPct: null, rugScore: null, rugDanger: null, devPct: null, graduationMin: null }), CFG, [...all]);
    expect(firstFailure(r)).toBeUndefined();
    expect(r.filter((x) => x.status === 'skip').map((x) => x.id).sort()).toEqual(['dev', 'fastGraduation', 'insiders', 'rugcheck']);
  });

  it('requires LP lock outside protocol pools', () => {
    const r = runFilters(goodFeatures({ dexId: 'raydium', lpLockedPct: 20 }), CFG, ['deep']);
    expect(firstFailure(r)?.id).toBe('lp');
  });
});

describe('score', () => {
  it('scores a strong token above and a weak token below the threshold', () => {
    expect(scoreFeatures(goodFeatures(), CFG).total).toBeGreaterThanOrEqual(CFG.score.threshold);
    const weak = scoreFeatures(goodFeatures({ traders5m: 10, holderChange5mPct: 0, organicScore: 5, netBuyers5m: -8, volumeChange5mPct: 0 }), CFG);
    expect(weak.total).toBeLessThan(CFG.score.threshold);
  });

  it('excludes parts without data from the denominator', () => {
    const s = scoreFeatures(goodFeatures({ volumeChange5mPct: null, buyImpactPct: null }), CFG);
    expect(s.parts.find((p) => p.id === 'smartMoney')?.value).toBeNull();
    expect(s.parts.find((p) => p.id === 'volumeAccel')?.value).toBeNull();
    expect(s.total).toBeGreaterThan(0);
  });

  it('penalises concentration and launch farms', () => {
    const clean = scoreFeatures(goodFeatures(), CFG).total;
    const farm = scoreFeatures(goodFeatures({ devMints: 5000, devMigrations: 3, top10Pct: 29 }), CFG).total;
    expect(farm).toBeLessThan(clean);
  });

  it('stays within 0..100', () => {
    const max = scoreFeatures(goodFeatures({ traders5m: 1e6, holderChange5mPct: 1e3, organicScore: 100, volumeChange5mPct: 1e6, buyImpactPct: 0, top10Pct: 0, devMints: 0, rugScore: 0 }), CFG);
    expect(max.total).toBeLessThanOrEqual(100);
    expect(scoreFeatures(goodFeatures({ traders5m: 0, holderChange5mPct: -50, organicScore: 0, netBuyers5m: -100, volumeChange5mPct: -50, buyImpactPct: 50, top10Pct: 90, rugScore: 100 }), CFG).total).toBeGreaterThanOrEqual(0);
  });
});

describe('cost model', () => {
  it('adds network costs and checks TP coverage', () => {
    const c = estimateCosts(0.1, 3, 0.0002);
    expect(c.networkPct).toBeCloseTo(0.4, 9);
    expect(c.totalPct).toBeCloseTo(3.4, 9);
    expect(tpCoversCosts(2, c, 3)).toBe(true); // 100 % gain vs 10.2 %
    expect(tpCoversCosts(1.1, c, 3)).toBe(false); // 10 % gain vs 10.2 %
  });
  it('constant-product swap includes fee and impact', () => {
    const out = ammSwapOut(1, 100, 1_000_000, 1);
    expect(out).toBeLessThan(10_000); // spot would be 10,000
    expect(out).toBeGreaterThan(9_700);
    expect(ammSwapOut(0, 1, 1, 0)).toBe(0);
  });
  it('position size respects the minimum', () => {
    expect(positionSizeSol(CFG, 10)).toBeCloseTo(0.1, 9);
    expect(positionSizeSol(CFG, 1)).toBe(CFG.sizing.minPositionSol);
  });
});

describe('RiskGuard', () => {
  const wallet = (over: Partial<WalletView> = {}): WalletView => ({
    startSol: 10,
    cashSol: 10,
    equitySol: 10,
    openPositions: 0,
    exposureSol: 0,
    todayPnlSol: 0,
    tradesLastHour: 0,
    consecutiveFailures: 0,
    lastEntryAt: null,
    holdsMint: false,
    openQty: null,
    halted: null,
    ...over,
  });
  const buy = (over: Partial<BuyIntent> = {}): BuyIntent => ({
    side: 'buy',
    strategyId: 's',
    mint: 'M',
    symbol: 'M',
    sizeSol: 0.1,
    slippageBps: 300,
    priceImpactPct: 1,
    dataAgeSec: 5,
    reason: 'test',
    ...over,
  });
  const limits = { maxOpenPositions: 5, maxExposurePct: 10 };

  it('approves a valid buy and lets executors consume it exactly once', () => {
    const g = new RiskGuard(DEFAULT_RISK_LIMITS);
    const d = g.check(buy(), wallet(), limits, true);
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(g.consume(d.order).side).toBe('buy');
    expect(() => g.consume(d.order)).toThrow('bereits verwendet');
  });

  it.each([
    ['Bot läuft nicht', buy(), wallet(), false],
    ['gestoppt', buy(), wallet({ halted: 'Tagesverlust' }), true],
    ['Tagesverlust-Limit', buy(), wallet({ todayPnlSol: -1.01 }), true],
    ['max. 1 SOL', buy({ sizeSol: 2 }), wallet(), true],
    ['Reserve', buy({ sizeSol: 0.1 }), wallet({ cashSol: 0.12 }), true],
    ['offene Positionen', buy(), wallet({ openPositions: 5 }), true],
    ['Exposure', buy({ sizeSol: 0.5 }), wallet({ exposureSol: 0.6 }), true],
    ['pro Stunde', buy(), wallet({ tradesLastHour: 12 }), true],
    ['bereits gehalten', buy(), wallet({ holdsMint: true }), true],
    ['Cooldown', buy(), wallet({ lastEntryAt: Date.now() - 60_000 }), true],
    ['fehlgeschlagene', buy(), wallet({ consecutiveFailures: 5 }), true],
    ['zu alt', buy({ dataAgeSec: 120 }), wallet(), true],
    ['Price Impact', buy({ priceImpactPct: 7 }), wallet(), true],
    ['Price Impact unbekannt', buy({ priceImpactPct: null }), wallet(), true],
    ['Slippage', buy({ slippageBps: 5000 }), wallet(), true],
  ] as [string, BuyIntent, WalletView, boolean][])('rejects buys: %s', (msg, intent, w, running) => {
    const d = new RiskGuard(DEFAULT_RISK_LIMITS).check(intent, w, limits, running);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toContain(msg);
  });

  it('flags the daily loss limit as a halt', () => {
    const d = new RiskGuard(DEFAULT_RISK_LIMITS).check(buy(), wallet({ todayPnlSol: -2 }), limits, true);
    expect(d).toMatchObject({ ok: false, halt: true });
  });

  it('always allows exits, even when halted or stopped, but not overselling', () => {
    const g = new RiskGuard(DEFAULT_RISK_LIMITS);
    const sell = { side: 'sell' as const, strategyId: 's', mint: 'M', symbol: 'M', positionId: 1, qty: 100, slippageBps: 500, reason: 'stop' };
    expect(g.check(sell, wallet({ halted: 'x', todayPnlSol: -9, openQty: 100 }), limits, false).ok).toBe(true);
    expect(g.check({ ...sell, qty: 101 }, wallet({ openQty: 100 }), limits, true).ok).toBe(false);
  });

  it('rejects forged, expired and revoked approvals', () => {
    let now = 1_000;
    const g = new RiskGuard(DEFAULT_RISK_LIMITS, () => now);
    expect(() => ApprovedOrder.issue(Symbol('fake'), buy(), now + 1000)).toThrow();
    const forged = Object.create(ApprovedOrder.prototype) as ApprovedOrder;
    expect(() => g.consume(forged)).toThrow('nicht von RiskGuard');
    const d1 = g.check(buy(), wallet(), limits, true);
    now += DEFAULT_RISK_LIMITS.approvalTtlMs + 1;
    if (d1.ok) expect(() => g.consume(d1.order)).toThrow('abgelaufen');
    const d2 = g.check(buy(), wallet(), limits, true);
    now += 1;
    g.revokeAll();
    if (d2.ok) expect(() => g.consume(d2.order)).toThrow('widerrufen');
    // A different guard instance cannot consume foreign approvals twice either.
    const d3 = g.check(buy(), wallet(), limits, true);
    if (d3.ok) {
      expect(Object.isFrozen(d3.order.intent)).toBe(true);
      expect(() => ((d3.order.intent as { sizeSol: number }).sizeSol = 99)).toThrow();
    }
  });
});

describe('exit rules', () => {
  const E = CFG.exits;
  const t0 = 1_000_000;
  const pos = (over: Partial<PositionState> = {}): PositionState => ({
    entryPriceSol: 1,
    qtyOpen: 100,
    highPriceSol: 1,
    lastHighAt: t0,
    openedAt: t0,
    tp1Done: false,
    entryLiquidityUsd: 50_000,
    ...over,
  });
  const mark = (priceSol: number, over: Partial<MarketMark> = {}): MarketMark => ({ priceSol, at: t0 + 5_000, liquidityUsd: 50_000, ...over });
  const cost = 2; // % exit cost

  it('holds inside the corridor', () => {
    expect(evaluateExit(pos(), mark(1.2), E, cost, t0 + 6_000)).toBeNull();
  });
  it('stop-loss is net of exit costs', () => {
    // 0.715 * 0.98 = 0.7007 > 0.7 -> hold; 0.71 * 0.98 = 0.696 -> stop
    expect(evaluateExit(pos(), mark(0.715), E, cost, t0 + 6_000)).toBeNull();
    expect(evaluateExit(pos(), mark(0.71), E, cost, t0 + 6_000)?.kind).toBe('stop');
  });
  it('takes partial profit at the TP1 multiple (net)', () => {
    expect(evaluateExit(pos(), mark(2.0), E, cost, t0 + 6_000)).toBeNull(); // 1.96 net
    const d = evaluateExit(pos(), mark(2.05), E, cost, t0 + 6_000);
    expect(d).toMatchObject({ kind: 'tp1', fraction: 0.5 });
  });
  it('after TP1: trailing stop from the high and break-even floor', () => {
    const p = pos({ tp1Done: true, highPriceSol: 3, lastHighAt: t0 + 5_000 });
    expect(evaluateExit(p, mark(2.3), E, cost, t0 + 6_000)).toBeNull(); // -23 % from high
    expect(evaluateExit(p, mark(2.2), E, cost, t0 + 6_000)?.kind).toBe('trailing'); // -26.7 %
    expect(evaluateExit(p, mark(1.0), E, cost, t0 + 6_000)?.kind).toBe('stop'); // below break-even
  });
  it('time stop, max hold, stale data and liquidity emergency', () => {
    expect(evaluateExit(pos(), mark(1.1, { at: t0 + 21 * 60_000 }), E, cost, t0 + 21 * 60_000)?.kind).toBe('time');
    const fresh = pos({ lastHighAt: t0 + 55 * 60_000 });
    expect(evaluateExit(fresh, mark(1.1, { at: t0 + 61 * 60_000 }), E, cost, t0 + 61 * 60_000)?.kind).toBe('maxHold');
    expect(evaluateExit(pos(), mark(1.1, { at: t0 }), E, cost, t0 + 200_000)?.kind).toBe('stale');
    expect(evaluateExit(pos(), mark(null as unknown as number, { priceSol: null }), E, cost, t0)?.kind).toBe('stale');
    expect(evaluateExit(pos(), mark(1.5, { liquidityUsd: 30_000 }), E, cost, t0 + 6_000)?.kind).toBe('liquidity');
  });
  it('reports display levels', () => {
    const l = exitLevels(pos(), E, cost);
    expect(l.stopPriceSol).toBeCloseTo(0.7 / 0.98, 9);
    expect(l.tp1PriceSol).toBeCloseTo(2 / 0.98, 9);
    const after = exitLevels(pos({ tp1Done: true, highPriceSol: 3 }), E, cost);
    expect(after.tp1PriceSol).toBeNull();
    expect(after.stopPriceSol).toBeCloseTo(2.25, 9); // trailing above break-even
  });
});

describe('features from real API fixtures', () => {
  it('maps Jupiter, DexScreener and RugCheck data', () => {
    const tokens = JSON.parse(fixture('jupiter-tokens-toptrending-5m.json')) as unknown[];
    const token = TokenInfoSchema.parse(tokens.find((t) => (t as { launchpad?: string }).launchpad === 'pump.fun'));
    const pairs = bestSolPairs((JSON.parse(fixture('dexscreener-tokens.pumptoken.json')) as unknown[]).map((p) => DexPairSchema.parse(p)));
    const rug = RugReportSchema.parse(JSON.parse(fixture('rugcheck-report.bonk.json')));
    const pair = pairs.values().next().value;
    const f = buildFeatures({ mint: token.id, now: Date.parse('2026-12-01T19:00:00Z'), token, pair, rug });
    expect(f.launchpad).toBe('pump.fun');
    expect(f.mintAuthorityDisabled).toBe(true);
    expect(f.liquidityUsd).toBeGreaterThan(0);
    expect(f.dexId).toBe('pumpswap');
    expect(f.traders5m).toBeGreaterThan(0);
    expect(f.top10Pct).not.toBeNull();
    expect(f.sinceGraduationMin).toBeGreaterThan(0);
    expect(f.sellQuoteOk).toBeNull();
    // BONK report: dev share matches Jupiter's devBalancePercentage (~1.66e-7 %).
    const bonk = buildFeatures({ mint: 'x', now: 0, rug });
    expect(bonk.devPct).toBeCloseTo(1.66e-7, 8);
    expect(bonk.insiderNetworks).toBeGreaterThan(0);
    expect(bonk.top10Pct).toBeGreaterThan(0);
  });
});
