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

export const TokenInfoSchema = z.looseObject({
  id: z.string(),
  name: z.string().nullable().optional(),
  symbol: z.string().nullable().optional(),
  decimals: z.number().int(),
  tokenProgram: z.string().optional(),
  isVerified: z.boolean().nullable().optional(),
  organicScore: z.number().nullable().optional(),
  audit: z
    .looseObject({
      mintAuthorityDisabled: z.boolean().optional(),
      freezeAuthorityDisabled: z.boolean().optional(),
      topHoldersPercentage: z.number().optional(),
      devBalancePercentage: z.number().optional(),
      isSus: z.boolean().optional(),
    })
    .nullable()
    .optional(),
});
export const TokensSearchSchema = z.array(TokenInfoSchema);
export type TokenInfo = z.infer<typeof TokenInfoSchema>;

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
}
