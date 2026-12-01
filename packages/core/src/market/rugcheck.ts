/**
 * RugCheck (read endpoints without key). Swagger: https://api.rugcheck.xyz/swagger/doc.json
 * No published rate limit -> conservative limiter + per-mint cache.
 */
import { z } from 'zod';
import { request, type FetchFn } from '../infra/http.js';
import { Priority, RateLimiter } from '../infra/rateLimiter.js';

export const RugReportSchema = z.looseObject({
  mint: z.string().optional(),
  creator: z.string().nullable().optional(),
  creatorBalance: z.number().nullable().optional(),
  mintAuthority: z.string().nullable().optional(),
  freezeAuthority: z.string().nullable().optional(),
  token: z.looseObject({ supply: z.union([z.number(), z.string()]).optional(), decimals: z.number().optional() }).nullable().optional(),
  token_extensions: z.unknown().optional(),
  transferFee: z.unknown().optional(),
  topHolders: z
    .array(
      z.looseObject({
        address: z.string(),
        owner: z.string().nullable().optional(),
        pct: z.number().nullable().optional(),
        insider: z.boolean().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  markets: z
    .array(
      z.looseObject({
        pubkey: z.string().optional(),
        marketType: z.string().optional(),
        /** Pool token accounts (the *Account fields are parsed account objects). */
        liquidityA: z.string().optional(),
        liquidityB: z.string().optional(),
        lp: z.looseObject({ lpLockedPct: z.number().nullable().optional() }).nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  risks: z.array(z.looseObject({ name: z.string(), level: z.string().optional(), score: z.number().optional() })).nullable().optional(),
  score: z.number().nullable().optional(),
  score_normalised: z.number().nullable().optional(),
  rugged: z.boolean().nullable().optional(),
  graphInsidersDetected: z.number().nullable().optional(),
  insiderNetworks: z.unknown().optional(),
  totalHolders: z.number().nullable().optional(),
});
export type RugReport = z.infer<typeof RugReportSchema> & {
  topHolders?: { address: string; owner?: string | null; pct?: number | null; insider?: boolean | null }[] | null;
  markets?: { pubkey?: string; liquidityA?: string; liquidityB?: string; lp?: { lpLockedPct?: number | null } | null }[] | null;
  insiderNetworks?: unknown;
};

export class RugCheckClient {
  readonly limiter = new RateLimiter('rugcheck', 20, 60_000);
  private cache = new Map<string, { at: number; report: RugReport }>();

  constructor(private readonly opts: { baseUrl?: string; fetchFn?: FetchFn; ttlMs?: number; now?: () => number } = {}) {}

  async report(mint: string, priority = Priority.Quote): Promise<RugReport> {
    const now = (this.opts.now ?? Date.now)();
    const hit = this.cache.get(mint);
    if (hit && now - hit.at < (this.opts.ttlMs ?? 10 * 60_000)) return hit.report;
    const report = (await request({
      upstream: 'rugcheck',
      url: `${this.opts.baseUrl ?? 'https://api.rugcheck.xyz'}/v1/tokens/${encodeURIComponent(mint)}/report`,
      schema: RugReportSchema,
      limiter: this.limiter,
      priority,
      timeoutMs: 15_000,
      retries: 1,
      ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
    })) as RugReport;
    this.cache.set(mint, { at: now, report });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return report;
  }
}
