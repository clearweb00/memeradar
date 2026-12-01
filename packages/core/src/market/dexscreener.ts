/**
 * DexScreener (no key). Docs: https://docs.dexscreener.com/api/reference
 * /tokens/v1/{chainId}/{addresses}: up to 30 addresses, 300 requests/min.
 */
import { z } from 'zod';
import { request, type FetchFn } from '../infra/http.js';
import { Priority, RateLimiter } from '../infra/rateLimiter.js';

export const WSOL = 'So11111111111111111111111111111111111111112';
export const DEX_MAX_ADDRESSES = 30;

const Txn = z.object({ buys: z.number(), sells: z.number() }).partial();
export const DexPairSchema = z.looseObject({
  chainId: z.string(),
  dexId: z.string(),
  pairAddress: z.string(),
  labels: z.array(z.string()).nullable().optional(),
  baseToken: z.object({ address: z.string(), name: z.string().optional(), symbol: z.string().optional() }),
  quoteToken: z.object({ address: z.string(), symbol: z.string().optional() }),
  priceNative: z.string().optional(),
  priceUsd: z.string().optional(),
  txns: z.object({ m5: Txn.optional(), h1: Txn.optional(), h6: Txn.optional(), h24: Txn.optional() }).partial().optional(),
  volume: z.record(z.string(), z.number()).optional(),
  priceChange: z.object({ m5: z.number(), h1: z.number(), h6: z.number(), h24: z.number() }).partial().nullable().optional(),
  liquidity: z.object({ usd: z.number(), base: z.number(), quote: z.number() }).partial().nullable().optional(),
  fdv: z.number().nullable().optional(),
  marketCap: z.number().nullable().optional(),
  pairCreatedAt: z.number().nullable().optional(),
});
export type DexPair = z.infer<typeof DexPairSchema>;

/** Best SOL-quoted pair per base token (highest USD liquidity). */
export function bestSolPairs(pairs: DexPair[]): Map<string, DexPair> {
  const out = new Map<string, DexPair>();
  for (const p of pairs) {
    if (p.chainId !== 'solana' || p.quoteToken.address !== WSOL) continue;
    const prev = out.get(p.baseToken.address);
    if (!prev || (p.liquidity?.usd ?? 0) > (prev.liquidity?.usd ?? 0)) out.set(p.baseToken.address, p);
  }
  return out;
}

export class DexScreenerClient {
  readonly limiter = new RateLimiter('dexscreener-pairs', 250, 60_000); // headroom below 300/min

  constructor(private readonly opts: { baseUrl?: string; fetchFn?: FetchFn } = {}) {}

  /** Best SOL pair per mint; batches of 30. Failing batches are skipped. */
  async pairs(mints: string[], priority = Priority.Background): Promise<Map<string, DexPair>> {
    const unique = [...new Set(mints)];
    const all: DexPair[] = [];
    for (let i = 0; i < unique.length; i += DEX_MAX_ADDRESSES) {
      const batch = unique.slice(i, i + DEX_MAX_ADDRESSES);
      try {
        const res = await request({
          upstream: 'dexscreener',
          url: `${this.opts.baseUrl ?? 'https://api.dexscreener.com'}/tokens/v1/solana/${batch.join(',')}`,
          schema: z.array(z.unknown()),
          limiter: this.limiter,
          priority,
          ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
        });
        for (const item of res) {
          const p = DexPairSchema.safeParse(item);
          if (p.success) all.push(p.data);
        }
      } catch {
        /* partial data is fine; callers treat missing pairs as unknown */
      }
    }
    return bestSolPairs(all);
  }
}
