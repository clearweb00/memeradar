/**
 * Paper engine end-to-end with mocked upstream APIs (no network):
 * discovery -> filters -> score -> RugCheck -> quotes -> RiskGuard -> paper fill
 * -> monitoring -> TP1 / trailing / stop-loss, plus the daily-loss halt.
 */
import type { StreamEvent } from '@memeradar/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventLog, type Notifier } from '../src/notify/notifier.js';
import { CandleStore } from '../src/market/candles.js';
import type { LiveExecutor } from '../src/live/liveExecutor.js';
import type { KeyVault } from '../src/wallet/vault.js';
import { BotEngine } from '../src/bot/engine.js';
import { PaperExecutor, seededRng } from '../src/bot/paperExecutor.js';
import { PaperStore } from '../src/bot/paperStore.js';
import { DEFAULT_RISK_LIMITS, RiskGuard } from '../src/bot/risk.js';
import { DEFAULT_STRATEGIES, type StrategyConfig } from '../src/bot/strategy.js';
import { nullLogger } from '../src/infra/logger.js';
import { DexScreenerClient, WSOL } from '../src/market/dexscreener.js';
import { JupiterDataClient } from '../src/market/jupiter.js';
import { RugCheckClient } from '../src/market/rugcheck.js';
import { Db } from '../src/store/db.js';

const GOOD = 'GoodMint11111111111111111111111111111111pump';
const BAD = 'BadMint111111111111111111111111111111111pump';
const DECIMALS = 6;
const SUPPLY = 1_000_000_000;

interface Market {
  priceSol: Record<string, number>; // SOL per token
  liquidityUsd: Record<string, number>;
  freeze: Record<string, boolean>;
}

function tokenInfo(mint: string, m: Market) {
  return {
    id: mint,
    name: mint === GOOD ? 'Good Coin' : 'Bad Coin',
    symbol: mint === GOOD ? 'GOOD' : 'BAD',
    decimals: DECIMALS,
    tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    launchpad: 'pump.fun',
    createdAt: new Date(Date.now() - 40 * 60_000).toISOString(),
    graduatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    holderCount: 900,
    organicScore: 70,
    liquidity: m.liquidityUsd[mint],
    stats5m: { priceChange: 8, holderChange: 4, volumeChange: 150, numBuys: 300, numSells: 200, numTraders: 180, numNetBuyers: 60, numOrganicBuyers: 40 },
    audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: !m.freeze[mint], topHoldersPercentage: 18, devMints: 2, devMigrations: 1 },
  };
}

function mockFetch(m: Market): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const p = url.pathname;
    if (p.endsWith('/tokens/v2/toptrending/5m')) return Response.json([tokenInfo(GOOD, m), tokenInfo(BAD, m)]);
    if (p.endsWith('/tokens/v2/search')) {
      return Response.json((url.searchParams.get('query') ?? '').split(',').filter((x) => x in m.priceSol).map((x) => tokenInfo(x, m)));
    }
    if (p.endsWith('/price/v3')) return Response.json({ [WSOL]: { usdPrice: 150 } });
    if (p.startsWith('/tokens/v1/solana/')) {
      const mints = p.split('/').pop()!.split(',');
      return Response.json(
        mints.filter((x) => x in m.priceSol).map((x) => ({
          chainId: 'solana',
          dexId: 'pumpswap',
          pairAddress: `pair-${x}`,
          baseToken: { address: x, symbol: x.slice(0, 4) },
          quoteToken: { address: WSOL, symbol: 'SOL' },
          priceNative: String(m.priceSol[x]),
          priceUsd: String(m.priceSol[x]! * 150),
          txns: { m5: { buys: 300, sells: 200 } },
          priceChange: { m5: 8, h1: 20 },
          liquidity: { usd: m.liquidityUsd[x], base: 1e8, quote: m.liquidityUsd[x]! / 150 / 2 },
          marketCap: m.priceSol[x]! * 150 * SUPPLY,
          pairCreatedAt: Date.now() - 10 * 60_000,
        })),
      );
    }
    if (p.includes('/v1/tokens/') && p.endsWith('/report')) {
      return Response.json({
        mintAuthority: null,
        freezeAuthority: null,
        creatorBalance: 0,
        token: { supply: SUPPLY * 10 ** DECIMALS, decimals: DECIMALS },
        topHolders: [{ address: 'h1', owner: 'o1', pct: 4, insider: false }],
        markets: [{ pubkey: 'pool', liquidityA: 'pa', liquidityB: 'pb', lp: { lpLockedPct: 100 } }],
        risks: [],
        score_normalised: 5,
        rugged: false,
      });
    }
    if (p.endsWith('/swap/v2/order')) {
      const inMint = url.searchParams.get('inputMint')!;
      const outMint = url.searchParams.get('outputMint')!;
      const amount = Number(url.searchParams.get('amount'));
      const fee = 0.005; // 50 bps (young token)
      if (inMint === WSOL) {
        const tokens = ((amount / 1e9) / m.priceSol[outMint]!) * (1 - fee) * 0.995;
        return Response.json({ outAmount: String(Math.floor(tokens * 10 ** DECIMALS)), priceImpact: 0.5, feeBps: 50, router: 'mock', swapType: 'aggregator' });
      }
      const sol = (amount / 10 ** DECIMALS) * m.priceSol[inMint]! * (1 - fee) * 0.995;
      return Response.json({ outAmount: String(Math.floor(sol * 1e9)), priceImpact: 0.5, feeBps: 50, router: 'mock', swapType: 'aggregator' });
    }
    return new Response('not mocked: ' + url.toString(), { status: 404 });
  }) as typeof fetch;
}

const engines: BotEngine[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.shutdown();
});

function setup(strategyOverrides: Partial<StrategyConfig> = {}, withLive = false, gatePassed = true) {
  const market: Market = {
    priceSol: { [GOOD]: 0.00001, [BAD]: 0.00002 },
    liquidityUsd: { [GOOD]: 60_000, [BAD]: 60_000 },
    freeze: { [GOOD]: false, [BAD]: true },
  };
  const fetchFn = mockFetch(market);
  const db = new Db(':memory:');
  const store = new PaperStore(db);
  const risk = new RiskGuard(DEFAULT_RISK_LIMITS);
  const jupiter = new JupiterDataClient({ baseUrl: 'https://api.jup.ag', getApiKey: () => 'k', fetchFn });
  const strategy: StrategyConfig = { ...DEFAULT_STRATEGIES[0]!, observe: { minSec: 0, maxSec: 900 }, ...strategyOverrides };
  const events: StreamEvent[] = [];
  const notify = vi.fn();
  const candles = new CandleStore(db);
  const liveCalls = { buys: [] as number[], sells: 0 };
  const vaultStub = { isUnlocked: true };
  const liveStub = {
    buy: async (order: Parameters<RiskGuard['consume']>[0]) => {
      const i = risk.consume(order);
      if (i.side !== 'buy') throw new Error('x');
      liveCalls.buys.push(i.sizeSol);
      return { qty: (i.sizeSol / market.priceSol[i.mint]!) * 0.99, solAmount: i.sizeSol + 0.000005, feeSol: 0.0001, source: 'jupiter-quote' as const, signature: 'S1' };
    },
    sell: async (order: Parameters<RiskGuard['consume']>[0]) => {
      const i = risk.consume(order);
      if (i.side !== 'sell') throw new Error('x');
      liveCalls.sells++;
      return { qty: i.qty, solAmount: i.qty * market.priceSol[i.mint]! * 0.99, feeSol: 0, source: 'jupiter-quote' as const, signature: 'S2' };
    },
    solBalance: async () => 1,
    reconcile: async () => 0,
  };
  const engine = new BotEngine({
    ...(withLive
      ? {
          live: {
            executor: liveStub as unknown as LiveExecutor,
            vault: vaultStub as unknown as KeyVault,
            gate: (st: StrategyConfig) => ({ strategyId: st.id, name: st.name, passed: gatePassed, trades: 120, required: 100, expectancySol: 0.01, maxDrawdownSol: 0, drawdownLimitSol: 3, reasons: [] }),
          },
        }
      : {}),
    events: new EventLog(db),
    notifier: { notify } as unknown as Notifier,
    candles,
    store,
    risk,
    executor: new PaperExecutor({ risk, jupiter, latencyMs: 0, failRate: 0, rng: seededRng(1), sleep: async () => {} }),
    jupiter,
    dex: new DexScreenerClient({ fetchFn }),
    rug: new RugCheckClient({ fetchFn }),
    feed: null,
    strategies: [strategy],
    logger: nullLogger,
    emit: (e) => events.push(e),
    usdPerEur: () => 1.09,
    timings: { discoveryMs: 1e9, observeMs: 1e9, monitorMs: 1e9 },
  });
  engines.push(engine);
  engine.init();
  return { engine, store, market, events, strategy, notify, candles, risk, liveCalls, vaultStub };
}

async function enter(env: ReturnType<typeof setup>) {
  env.engine.command('start');
  await env.engine.discoveryTick();
  await env.engine.observeTick();
}

describe('BotEngine (paper)', () => {
  it('buys the clean token and rejects the one with active freeze authority', async () => {
    const env = await (async () => {
      const e = setup();
      await enter(e);
      return e;
    })();
    const cands = env.store.candidates(10);
    expect(cands.find((c) => c.mint === BAD)).toMatchObject({ status: 'rejected', stage: 'cheap' });
    expect(cands.find((c) => c.mint === BAD)?.reason).toContain('Freeze-Authority');
    const good = cands.find((c) => c.mint === GOOD)!;
    expect(good.status).toBe('bought');
    expect(good.filters.find((f) => f.id === 'exitTest')?.status).toBe('pass');
    const open = env.store.openPositions();
    expect(open).toHaveLength(1);
    // 1 % of 10 SOL budget + network cost
    expect(open[0]!.cost_sol).toBeCloseTo(0.1 + 0.0002, 9);
    const w = env.store.walletView('basis', null);
    expect(w.cashSol).toBeCloseTo(10 - 0.1002, 9);
    expect(env.events.some((e) => e.type === 'trade' && e.data.side === 'buy')).toBe(true);
    // no second entry into the same token
    await env.engine.discoveryTick();
    await env.engine.observeTick();
    expect(env.store.openPositions()).toHaveLength(1);
  });

  it('takes 50 % profit at 2x net, then exits the rest on the trailing stop', async () => {
    const env = setup();
    await enter(env);
    const pos = env.store.openPositions()[0]!;
    env.market.priceSol[GOOD] = 0.00001 * 2.3; // well above 2x net of costs
    await env.engine.monitorTick();
    let p = env.store.position(pos.id)!;
    expect(p.tp1_done).toBe(1);
    expect(p.qty_open).toBeCloseTo(pos.qty / 2, 6);
    env.market.priceSol[GOOD] = 0.00001 * 3; // new high
    await env.engine.monitorTick();
    env.market.priceSol[GOOD] = 0.00001 * 3 * 0.7; // -30 % from high -> trailing
    await env.engine.monitorTick();
    p = env.store.position(pos.id)!;
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toContain('Trailing');
    expect(p.proceeds_sol).toBeGreaterThan(p.cost_sol * 2); // ~ +115 % overall
    const s = env.engine.summary(env.strategy);
    expect(s.closedTrades).toBe(1);
    expect(s.winRate).toBe(1);
    expect(s.realizedSol).toBeCloseTo(p.proceeds_sol - p.cost_sol, 9);
    const trades = env.store.trades(10);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(2);
    expect(trades.every((t) => t.mode === 'PAPER' && t.source === 'jupiter-quote')).toBe(true);
  });

  it('stops out at -30 % net and exits even while the bot is stopped', async () => {
    const env = setup();
    await enter(env);
    env.engine.command('stop');
    env.market.priceSol[GOOD] = 0.00001 * 0.68;
    await env.engine.monitorTick();
    const closed = env.store.recentPositions(5).find((x) => x.mint === GOOD)!;
    expect(env.engine.botState).toBe('stopped');
    expect(closed.status).toBe('closed');
    expect(closed.exit_reason).toContain('Stop-Loss');
    expect(closed.proceeds_sol / closed.cost_sol).toBeLessThan(0.7);
  });

  it('exits on a liquidity collapse', async () => {
    const env = setup();
    await enter(env);
    env.market.liquidityUsd[GOOD] = 20_000; // -67 %
    await env.engine.monitorTick();
    expect(env.store.recentPositions(1)[0]!.exit_reason).toContain('Liquidität');
  });

  it('halts the strategy after the daily loss limit and blocks new entries', async () => {
    const env = setup({ sizing: { ...DEFAULT_STRATEGIES[0]!.sizing, positionPct: 5, minPositionSol: 0.05 } });
    // Loss of ~1.1 SOL on a 10 SOL wallet (> 10 % daily limit) via a faked closed trade.
    env.store.ensureWallet('basis', 10);
    const { positionId } = env.store.openPosition({
      strategyId: 'basis', mint: 'Old', symbol: 'OLD', decimals: 6, qty: 1000, costSol: 1.2, priceSol: 0.0012, liquidityUsd: 1,
      exitCostPct: 1, entryReason: 't', score: 1, features: {}, fill: { feeSol: 0, source: 'test', solUsd: null, usdPerEur: null },
    });
    env.store.sell(positionId, { qty: 1000, proceedsSol: 0.1, feeSol: 0, source: 'test', reason: 'loss', solUsd: null, usdPerEur: null });
    await enter(env);
    const good = env.store.candidates(10).find((c) => c.mint === GOOD)!;
    expect(good.status).toBe('rejected');
    expect(good.reason).toContain('Tagesverlust-Limit');
    expect(env.engine.summary(env.strategy).halted).toContain('Tagesverlust');
  });

  it('runs discovery immediately on start (no manual tick)', async () => {
    const env = setup();
    env.engine.command('start');
    for (let i = 0; i < 50 && env.store.candidates(10).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(env.store.candidates(10).length).toBeGreaterThan(0);
  });

  it('logs feed events, records candles and notifies on buy and sell', async () => {
    const env = setup();
    await enter(env);
    env.market.priceSol[GOOD] = 0.00001 * 0.6;
    await env.engine.monitorTick();
    const feed = env.events.filter((e) => e.type === 'event').map((e) => (e.data as { type: string }).type);
    expect(feed).toEqual(expect.arrayContaining(['bot.start', 'buy', 'sell']));
    expect(env.notify.mock.calls.map((c) => (c[0] as { kind: string }).kind)).toEqual(['buy', 'sell']);
    expect((env.notify.mock.calls[1]![0] as { title: string }).title).toContain('Verkauft');
    expect(env.candles.oneMinute(GOOD, 0).length).toBeGreaterThan(0);
    expect(env.store.tokenInfo(GOOD)?.pairAddress).toBe(`pair-${GOOD}`);
  });

  it('manual sell closes a position', async () => {
    const env = setup();
    await enter(env);
    const id = env.store.openPositions()[0]!.id;
    const p = await env.engine.manualSell(id);
    expect(p.status).toBe('closed');
    expect(p.exitReason).toContain('Manuell');
    await expect(env.engine.manualSell(id)).rejects.toThrow('nicht offen');
  });

  it('does not buy while paused but keeps observing', async () => {
    const env = setup();
    env.engine.command('start');
    env.engine.command('pause');
    await env.engine.discoveryTick();
    await env.engine.observeTick();
    expect(env.store.openPositions()).toHaveLength(0);
    const good = env.store.candidates(10).find((c) => c.mint === GOOD)!;
    expect(good).toMatchObject({ status: 'observing', stage: 'paused' });
    env.engine.command('start');
    await env.engine.observeTick();
    expect(env.store.openPositions()).toHaveLength(1);
  });

  describe('LIVE mode', () => {
    it('refuses LIVE without a passed gate', () => {
      const env = setup({}, true, false);
      expect(() => env.engine.setMode('LIVE')).toThrow('LIVE-Gate');
      expect(env.engine.botMode).toBe('PAPER');
    });

    it('trades real money only with Mini-LIVE size and keeps paper books separate', async () => {
      const env = setup({}, true, true);
      env.engine.setMode('LIVE');
      await enter(env);
      expect(env.liveCalls.buys).toEqual([0.02]); // capped from 0.1 SOL (1 % of 10 SOL)
      const pos = env.store.openPositions()[0]!;
      expect(pos.mode).toBe('LIVE');
      expect(env.store.walletView('basis', null).cashSol).toBe(10); // paper wallet untouched
      // stop-loss on the LIVE position -> live executor sells
      env.market.priceSol[GOOD] = 0.00001 * 0.6;
      await env.engine.monitorTick();
      expect(env.liveCalls.sells).toBe(1);
      expect(env.store.position(pos.id)!.status).toBe('closed');
      expect(env.engine.summary(env.strategy).closedTrades).toBe(0); // paper stats exclude LIVE
    });

    it('does not sell LIVE positions while the vault is locked and raises an alert', async () => {
      const env = setup({}, true, true);
      env.engine.setMode('LIVE');
      await enter(env);
      env.vaultStub.isUnlocked = false;
      env.market.priceSol[GOOD] = 0.00001 * 0.6;
      await env.engine.monitorTick();
      expect(env.liveCalls.sells).toBe(0);
      expect(env.events.some((e) => e.type === 'event' && (e.data as { type: string }).type === 'live.locked')).toBe(true);
      expect(env.notify.mock.calls.some((c) => (c[0] as { kind: string }).kind === 'error')).toBe(true);
    });

    it('emergency stop: stops, switches to PAPER, revokes approvals and sells everything', async () => {
      const env = setup({}, true, true);
      env.engine.setMode('LIVE');
      await enter(env);
      const stale = env.risk.check(
        { side: 'buy', strategyId: 'basis', mint: 'X', symbol: 'X', sizeSol: 0.01, slippageBps: 100, priceImpactPct: 1, dataAgeSec: 1, reason: 't' },
        env.store.walletView('basis', 'X'),
        { maxOpenPositions: 5, maxExposurePct: 10 },
        true,
      );
      const st = await env.engine.emergencyStop(true);
      expect(st).toMatchObject({ state: 'stopped', mode: 'PAPER' });
      expect(env.store.openPositions()).toHaveLength(0);
      expect(env.liveCalls.sells).toBe(1);
      if (stale.ok) expect(() => env.risk.consume(stale.order)).toThrow('widerrufen');
    });
  });
});
