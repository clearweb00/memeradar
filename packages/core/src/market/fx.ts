/**
 * USD/EUR reference rate from the European Central Bank (daily XML, free, no key).
 * The ECB publishes "1 EUR = x USD"; EUR value = USD value / x.
 */
import { request, type FetchFn } from '../infra/http.js';
import type { FxRate, FxRepo } from '../store/repos.js';

export const FX_PAIR_EUR_USD = 'EUR/USD';

export function parseEcbDaily(xml: string): FxRate {
  const date = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml)?.[1];
  const rate = /<Cube\s+currency=['"]USD['"]\s+rate=['"]([\d.]+)['"]/.exec(xml)?.[1];
  if (!date || !rate) throw new Error('ECB: USD rate not found');
  const value = Number(rate);
  if (!Number.isFinite(value) || value <= 0.2 || value >= 5) throw new Error('ECB: implausible USD rate');
  return { date, rate: value, source: 'EZB-Referenzkurs' };
}

export class FxService {
  private cached: FxRate | undefined;
  private fetchedAt = 0;

  constructor(
    private readonly opts: {
      url: string;
      repo: FxRepo;
      fetchFn?: FetchFn;
      maxAgeMs?: number;
      now?: () => number;
    },
  ) {
    this.cached = opts.repo.latest(FX_PAIR_EUR_USD);
  }

  /** Last known rate without network access. */
  cachedRate(): number | null {
    return this.cached?.rate ?? null;
  }

  /** Returns the latest known rate; refreshes from the ECB at most every `maxAgeMs`. */
  async usdPerEur(): Promise<FxRate | undefined> {
    const now = (this.opts.now ?? Date.now)();
    if (this.cached && now - this.fetchedAt < (this.opts.maxAgeMs ?? 6 * 3600_000)) return this.cached;
    try {
      const xml = await request<string>({
        upstream: 'ecb',
        url: this.opts.url,
        responseType: 'text',
        ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
      });
      const fx = parseEcbDaily(xml);
      this.opts.repo.upsert(FX_PAIR_EUR_USD, fx);
      this.cached = fx;
      this.fetchedAt = now;
    } catch {
      // Keep last known rate (stale but better than nothing); callers show the date.
      this.fetchedAt = now - (this.opts.maxAgeMs ?? 6 * 3600_000) + 5 * 60_000; // retry in 5 min
    }
    return this.cached;
  }
}
