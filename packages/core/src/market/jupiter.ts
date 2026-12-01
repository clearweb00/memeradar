/**
 * Jupiter Price API V3 and Tokens API V2 (read-only).
 * Docs: https://developers.jup.ag/docs/price/index.md, https://developers.jup.ag/docs/tokens/index.md
 *
 * All Jupiter endpoints (except /swap/v2/execute) share ONE per-organisation
 * budget: keyless 30/min, Free 60/min. The shared limiter enforces it.
 */
import { z } from 'zod';
import { request, type FetchFn } from '../infra/http.js';
import { Priority, RateLimiter } from '../infra/rateLimiter.js';

export const PRICE_V3_MAX_IDS = 50;
export const TOKENS_V2_MAX_IDS = 100;

// Entries can lack a usable price; such entries are dropped instead of failing the whole batch.
export const PriceV3Schema = z.record(
  z.string(),
  z.looseObject({
    usdPrice: z.number().nullable().optional(),
    decimals: z.number().int().optional(),
    blockId: z.number().nullable().optional(),
    priceChange24h: z.number().nullable().optional(),
    liquidity: z.number().nullable().optional(),
    createdAt: z.string().optional(),
  }),
);
export type PriceV3 = z.infer<typeof PriceV3Schema>;
export interface PriceInfo {
  usdPrice: number;
  change24hPct: number | null;
}

const StatsSchema = z
  .looseObject({
    priceChange: z.number().optional(),
    holderChange: z.number().optional(),
    liquidityChange: z.number().optional(),
    volumeChange: z.number().optional(),
    numBuys: z.number().optional(),
    numSells: z.number().optional(),
    numTraders: z.number().optional(),
    numOrganicBuyers: z.number().optional(),
    numNetBuyers: z.number().optional(),
  })
  .nullable()
  .optional();

export const TokenInfoSchema = z.looseObject({
  id: z.string(),
  name: z.string().nullable().optional(),
  symbol: z.string().nullable().optional(),
  decimals: z.number().int(),
  tokenProgram: z.string().optional(),
  isVerified: z.boolean().nullable().optional(),
  organicScore: z.number().nullable().optional(),
  holderCount: z.number().nullable().optional(),
  usdPrice: z.number().nullable().optional(),
  liquidity: z.number().nullable().optional(),
  mcap: z.number().nullable().optional(),
  launchpad: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  graduatedAt: z.string().nullable().optional(),
  graduatedPool: z.string().nullable().optional(),
  dev: z.string().nullable().optional(),
  stats5m: StatsSchema,
  stats1h: StatsSchema,
  audit: z
    .looseObject({
      mintAuthorityDisabled: z.boolean().optional(),
      freezeAuthorityDisabled: z.boolean().optional(),
      topHoldersPercentage: z.number().optional(),
      devBalancePercentage: z.number().optional(),
      devMints: z.number().optional(),
      devMigrations: z.number().optional(),
      isSus: z.boolean().optional(),
    })
    .nullable()
    .optional(),
});
export const TokensSearchSchema = z.array(TokenInfoSchema);
export type TokenInfo = z.infer<typeof TokenInfoSchema>;

export const QuoteSchema = z.looseObject({
  requestId: z.string().optional(),
  inAmount: z.string().optional(),
  outAmount: z.string().optional(),
  otherAmountThreshold: z.string().optional(),
  priceImpact: z.number().nullable().optional(),
  feeBps: z.number().nullable().optional(),
  router: z.string().nullable().optional(),
  swapType: z.string().nullable().optional(),
  errorCode: z.number().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  error: z.string().optional(),
});
export interface Quote {
  inAmount: bigint;
  outAmount: bigint;
  priceImpactPct: number;
  feeBps: number;
  router: string | null;
}

export class NoRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoRouteError';
  }
}

const chunk = <T>(arr: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, i * size + size));

export interface JupiterDataClientOptions {
  baseUrl: string;
  getApiKey: () => string | undefined;
  fetchFn?: FetchFn;
  limiter?: RateLimiter;
}

export class JupiterDataClient {
  readonly limiter: RateLimiter;

  constructor(private readonly opts: JupiterDataClientOptions) {
    this.limiter = opts.limiter ?? new RateLimiter('jupiter-main', 30, 60_000);
    this.syncLimit();
  }

  /** Keyless 30/min, with key (Free plan) 60/min. */
  syncLimit(): void {
    this.limiter.setLimit(this.opts.getApiKey() ? 60 : 30);
  }

  private headers(): Record<string, string> {
    const key = this.opts.getApiKey();
    return key ? { 'x-api-key': key, accept: 'application/json' } : { accept: 'application/json' };
  }

  /**
   * USD prices (mint -> { usdPrice, change24hPct }). Tokens without a reliable price are absent.
   * Batches fail independently; throws only if every batch failed.
   */
  async prices(mints: string[], priority = Priority.Background): Promise<Map<string, PriceInfo>> {
    const out = new Map<string, PriceInfo>();
    const batches = chunk([...new Set(mints)], PRICE_V3_MAX_IDS);
    let failures = 0;
    let lastErr: unknown;
    for (const ids of batches) {
      const url = `${this.opts.baseUrl}/price/v3?ids=${ids.map(encodeURIComponent).join(',')}`;
      try {
        const res = await request({
          upstream: 'jupiter-price',
          url,
          schema: PriceV3Schema,
          init: { headers: this.headers() },
          limiter: this.limiter,
          priority,
          ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
        });
        for (const [mint, p] of Object.entries(res)) {
          if (typeof p.usdPrice !== 'number' || !Number.isFinite(p.usdPrice) || p.usdPrice < 0) continue;
          const ch = p.priceChange24h;
          out.set(mint, {
            usdPrice: p.usdPrice,
            // > -100 % keeps the "previous value" computation finite.
            change24hPct: typeof ch === 'number' && Number.isFinite(ch) && ch > -100 ? ch : null,
          });
        }
      } catch (err) {
        failures++;
        lastErr = err;
      }
    }
    if (batches.length > 0 && failures === batches.length) throw lastErr;
    return out;
  }

  /** Token metadata (name, symbol, decimals, verification, audit flags). Partial on batch failures. */
  async tokens(mints: string[], priority = Priority.Background): Promise<TokenInfo[]> {
    const out: TokenInfo[] = [];
    const batches = chunk([...new Set(mints)], TOKENS_V2_MAX_IDS);
    let failures = 0;
    let lastErr: unknown;
    for (const ids of batches) {
      const url = `${this.opts.baseUrl}/tokens/v2/search?query=${ids.map(encodeURIComponent).join(',')}`;
      try {
        const res = await request({
          upstream: 'jupiter-tokens',
          url,
          schema: z.array(z.unknown()),
          init: { headers: this.headers() },
          limiter: this.limiter,
          priority,
          ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
        });
        // Validate per item so one odd token does not discard the batch.
        for (const item of res) {
          const parsed = TokenInfoSchema.safeParse(item);
          if (parsed.success) out.push(parsed.data);
        }
      } catch (err) {
        failures++;
        lastErr = err;
      }
    }
    if (batches.length > 0 && failures === batches.length) throw lastErr;
    return out;
  }

  /** Discovery: newest first pools (default 30). */
  async recent(priority = Priority.Background): Promise<TokenInfo[]> {
    return this.list(`${this.opts.baseUrl}/tokens/v2/recent`, priority);
  }

  /** Discovery: category lists, e.g. toptrending/5m. */
  async category(category: 'toptrending' | 'toptraded' | 'toporganicscore', interval: '5m' | '1h' | '6h' | '24h', limit = 50, priority = Priority.Background): Promise<TokenInfo[]> {
    return this.list(`${this.opts.baseUrl}/tokens/v2/${category}/${interval}?limit=${limit}`, priority);
  }

  private async list(url: string, priority: Priority): Promise<TokenInfo[]> {
    const res = await request({
      upstream: 'jupiter-tokens',
      url,
      schema: z.array(z.unknown()),
      init: { headers: this.headers() },
      limiter: this.limiter,
      priority,
      ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
    });
    const out: TokenInfo[] = [];
    for (const item of res) {
      const p = TokenInfoSchema.safeParse(item);
      if (p.success) out.push(p.data);
    }
    return out;
  }

  /**
   * Quote-only swap order (no `taker` => no transaction is built). Used for the
   * exit/honeypot test and realistic paper fills. Amounts in raw units.
   */
  async quote(inputMint: string, outputMint: string, amount: bigint, slippageBps: number, priority = Priority.Quote): Promise<Quote> {
    const url =
      `${this.opts.baseUrl}/swap/v2/order?inputMint=${inputMint}&outputMint=${outputMint}` +
      `&amount=${amount.toString()}&slippageBps=${slippageBps}` +
      // Same router set as LIVE execution (Metis only), so paper fills match what LIVE could get.
      `&excludeRouters=jupiterz,dflow,okx`;
    let res: z.infer<typeof QuoteSchema>;
    try {
      res = await request({
        upstream: 'jupiter-quote',
        url,
        schema: QuoteSchema,
        init: { headers: this.headers() },
        limiter: this.limiter,
        priority,
        retries: 1,
        ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
      });
    } catch (err) {
      if ((err as { status?: number }).status === 400) throw new NoRouteError('Jupiter: keine Route');
      throw err;
    }
    if (res.errorCode || res.error || !res.outAmount || res.outAmount === '0') {
      throw new NoRouteError(res.errorMessage ?? res.error ?? 'Jupiter: keine Route');
    }
    return {
      inAmount: BigInt(res.inAmount ?? amount.toString()),
      outAmount: BigInt(res.outAmount),
      priceImpactPct: Math.abs(res.priceImpact ?? 0),
      feeBps: res.feeBps ?? 0,
      router: res.router ?? null,
    };
  }
}
