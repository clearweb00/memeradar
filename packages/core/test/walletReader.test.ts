import { afterEach, describe, expect, it, vi } from 'vitest';
import { nullLogger } from '../src/infra/logger.js';
import { FxService } from '../src/market/fx.js';
import { JupiterDataClient } from '../src/market/jupiter.js';
import { RpcPool } from '../src/solana/rpcPool.js';
import { Db } from '../src/store/db.js';
import { FxRepo, TokenMetaRepo } from '../src/store/repos.js';
import { change24hAtCurrentHoldings, rawToUi, TOKEN_2022_PROGRAM, WalletReader, WSOL_MINT } from '../src/wallet/walletReader.js';
import { fixture, parsedTokenAccount, startMockRpc } from './helpers.js';

const OWNER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const T22 = 'T22aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'.slice(0, 44);
const NFT = 'NFTaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'.slice(0, 44);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

describe('rawToUi', () => {
  it('converts without precision surprises', () => {
    expect(rawToUi('123456', 5)).toBe(1.23456);
    expect(rawToUi('5', 9)).toBe(0.000000005);
    expect(rawToUi('42', 0)).toBe(42);
  });
});

describe('change24hAtCurrentHoldings', () => {
  it('computes the price effect on current holdings', () => {
    // 110 now after +10 % => 100 before; 50 unchanged (no data) => +10 on 150 before
    const r = change24hAtCurrentHoldings([
      { value: 110, pct: 10 },
      { value: 50, pct: null },
      { value: null, pct: 99 },
    ]);
    expect(r.usd).toBeCloseTo(10, 9);
    expect(r.pct).toBeCloseTo((10 / 150) * 100, 9);
  });
  it('returns nulls without any 24 h data and handles losses', () => {
    expect(change24hAtCurrentHoldings([{ value: 5, pct: null }])).toEqual({ usd: null, pct: null });
    const r = change24hAtCurrentHoldings([{ value: 50, pct: -50 }]);
    expect(r.usd).toBeCloseTo(-50, 9);
    expect(r.pct).toBeCloseTo(-50, 9);
  });
});

describe('WalletReader', () => {
  it('builds an overview with USD/EUR values, Token-2022 support, NFT filtering and warnings', async () => {
    const rpc = await startMockRpc((method, params) => {
      if (method === 'getBalance') return { result: { context: { slot: 1 }, value: 2_500_000_000 } };
      if (method === 'getTokenAccountsByOwner') {
        const program = (params[1] as { programId: string }).programId;
        if (program === TOKEN_2022_PROGRAM) return { result: { context: { slot: 1 }, value: [parsedTokenAccount(T22, '1000', 2, 'spl-token-2022')] } };
        return {
          result: {
            context: { slot: 1 },
            value: [
              parsedTokenAccount(BONK, '100000000', 5), // 1000 BONK
              parsedTokenAccount(BONK, '50000000', 5), // second account, same mint -> aggregated
              parsedTokenAccount(NFT, '1', 0), // NFT -> hidden
              parsedTokenAccount('Zero111111111111111111111111111111111111111', '0', 6), // zero -> skipped
            ],
          },
        };
      }
      return { error: { code: -32601, message: 'unknown' } };
    });
    closers.push(rpc.close);

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/price/v3')) {
        return Response.json({ [WSOL_MINT]: { usdPrice: 100, priceChange24h: 10 }, [BONK]: { usdPrice: 0.00002 }, [T22]: { usdPrice: null } });
      }
      if (url.includes('/tokens/v2/search')) return new Response(fixture('jupiter-tokens-search.bonk.json'));
      if (url.includes('eurofxref')) return new Response(fixture('ecb-eurofxref-daily.xml'));
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const db = new Db(':memory:');
    const reader = new WalletReader({
      rpc: new RpcPool([{ url: rpc.url, label: 'mock' }], { logger: nullLogger }),
      jupiter: new JupiterDataClient({ baseUrl: 'https://api.jup.ag', getApiKey: () => undefined, fetchFn }),
      fx: new FxService({ url: 'https://ecb/eurofxref-daily.xml', repo: new FxRepo(db), fetchFn }),
      tokenMeta: new TokenMetaRepo(db),
      logger: nullLogger,
      isPublicRpc: () => true,
      now: () => new Date('2026-12-01T12:00:00Z'),
    });

    const o = await reader.overview(OWNER);
    expect(o.sol).toEqual({ lamports: '2500000000', ui: 2.5, usdValue: 250, eurValue: 250 / 1.0907, change24hPct: 10 });
    // SOL +10 % in 24 h, BONK unknown change: previous value 250/1.1 + 0.03
    expect(o.change24h.usd).toBeCloseTo(250 - 250 / 1.1, 9);
    const bonk = o.tokens.find((t) => t.mint === BONK)!;
    expect(bonk).toMatchObject({ symbol: 'Bonk', amountRaw: '150000000', uiAmount: 1500, usdPrice: 0.00002, verified: true });
    expect(bonk.usdValue).toBeCloseTo(0.03, 10);
    const t22 = o.tokens.find((t) => t.mint === T22)!;
    expect(t22).toMatchObject({ tokenProgram: 'token-2022', uiAmount: 10, usdValue: null });
    expect(o.tokens.map((t) => t.mint)).not.toContain(NFT);
    expect(o.totals.usd).toBeCloseTo(250.03, 6);
    expect(o.totals.eur).toBeCloseTo(250.03 / 1.0907, 6);
    expect(o.prices).toEqual({ solUsd: 100, usdPerEur: 1.0907, fxDate: '2026-12-01' });
    expect(o.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('NFT'),
        expect.stringContaining('Öffentlicher Solana-RPC'),
        expect.stringContaining('1 Token ohne verlässlichen Preis'),
      ]),
    );

    // Second call uses cached metadata (no new tokens request).
    const tokenCalls = () => fetchFn.mock.calls.filter((c) => String(c[0]).includes('/tokens/v2')).length;
    const before = tokenCalls();
    await reader.overview(OWNER);
    expect(tokenCalls()).toBe(before);
    db.close();
  });

  it('degrades gracefully when price and FX services are down', async () => {
    const rpc = await startMockRpc((method) =>
      method === 'getBalance'
        ? { result: { context: { slot: 1 }, value: 1_000_000_000 } }
        : { result: { context: { slot: 1 }, value: [] } },
    );
    closers.push(rpc.close);
    const down = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    const db = new Db(':memory:');
    const reader = new WalletReader({
      rpc: new RpcPool([{ url: rpc.url, label: 'mock' }], { logger: nullLogger }),
      jupiter: new JupiterDataClient({ baseUrl: 'https://api.jup.ag', getApiKey: () => undefined, fetchFn: down }),
      fx: new FxService({ url: 'https://ecb/x.xml', repo: new FxRepo(db), fetchFn: down }),
      tokenMeta: new TokenMetaRepo(db),
      logger: nullLogger,
      isPublicRpc: () => false,
    });
    const o = await reader.overview(OWNER);
    expect(o.sol.ui).toBe(1);
    expect(o.sol.usdValue).toBeNull();
    expect(o.totals).toEqual({ usd: null, eur: null });
    expect(o.warnings).toEqual(expect.arrayContaining([expect.stringContaining('Preise'), expect.stringContaining('EUR-Kurs')]));
    db.close();
  }, 30_000);
});
