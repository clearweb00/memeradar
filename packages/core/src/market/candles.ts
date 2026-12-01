/**
 * Candles for the token chart.
 * - Own 1-minute candles from the price snapshots the bot fetches anyway
 *   (DexScreener every 10–15 s) -> no extra API calls, live updates.
 * - History from GeckoTerminal when a chart is opened (public API is tightly
 *   rate limited: cached, throttled, and optional).
 */
import type { Candle, ChartTf } from '@memeradar/shared';
import { z } from 'zod';
import { request, type FetchFn } from '../infra/http.js';
import { Priority, RateLimiter } from '../infra/rateLimiter.js';
import type { Db } from '../store/db.js';

export class CandleStore {
  constructor(private readonly db: Db) {}

  /** Folds one price observation into its 1-minute candle. */
  record(mint: string, tsMs: number, price: number): void {
    if (!(price > 0) || !Number.isFinite(price)) return;
    const t = Math.floor(tsMs / 60_000) * 60;
    this.db.raw
      .prepare(
        `INSERT INTO candles_1m (mint, t, o, h, l, c, n) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(mint, t) DO UPDATE SET h = MAX(h, excluded.h), l = MIN(l, excluded.l), c = excluded.c, n = n + 1`,
      )
      .run(mint, t, price, price, price, price);
  }

  oneMinute(mint: string, fromSec: number): Candle[] {
    return (
      this.db.raw.prepare('SELECT t, o, h, l, c FROM candles_1m WHERE mint = ? AND t >= ? ORDER BY t').all(mint, fromSec) as {
        t: number;
        o: number;
        h: number;
        l: number;
        c: number;
      }[]
    ).map((r) => ({ ...r, v: null }));
  }

  /** Deletes own candles older than `keepDays` (they are only a live supplement). */
  prune(nowMs: number, keepDays = 14): number {
    return Number(this.db.raw.prepare('DELETE FROM candles_1m WHERE t < ?').run(Math.floor(nowMs / 1000) - keepDays * 86400).changes);
  }
}

/** Aggregates ascending 1-minute candles into `tf`-minute candles. */
export function aggregate(candles: Candle[], tfMin: number): Candle[] {
  if (tfMin <= 1) return candles;
  const size = tfMin * 60;
  const out: Candle[] = [];
  for (const c of candles) {
    const t = Math.floor(c.t / size) * size;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, c.h);
      last.l = Math.min(last.l, c.l);
      last.c = c.c;
      last.v = last.v === null || c.v === null ? (last.v ?? c.v) : last.v + c.v;
    } else {
      out.push({ ...c, t });
    }
  }
  return out;
}

/**
 * Merges history (authoritative, from real trades) with own snapshot candles,
 * which only fill minutes the history does not cover yet.
 */
export function mergeCandles(history: Candle[], own: Candle[]): Candle[] {
  const byT = new Map<number, Candle>();
  for (const c of own) byT.set(c.t, c);
  for (const c of history) byT.set(c.t, c);
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

const OhlcvSchema = z.object({
  data: z.object({ attributes: z.object({ ohlcv_list: z.array(z.array(z.number()).min(5)) }) }),
});

export class GeckoTerminalClient {
  /** Public API: very tight, undocumented-in-headers limit -> 8/min + 429 backoff. */
  readonly limiter = new RateLimiter('geckoterminal', 8, 60_000);
  private cache = new Map<string, { at: number; candles: Candle[] }>();
  private blockedUntil = 0;

  constructor(private readonly opts: { baseUrl?: string; fetchFn?: FetchFn; now?: () => number; ttlMs?: number } = {}) {}

  /** Candles in SOL per token (quote currency), ascending. Returns null when unavailable. */
  async ohlcv(pool: string, tf: ChartTf, limit = 300): Promise<Candle[] | null> {
    const now = (this.opts.now ?? Date.now)();
    const key = `${pool}:${tf}`;
    const hit = this.cache.get(key);
    if (hit && now - hit.at < (this.opts.ttlMs ?? 60_000)) return hit.candles;
    if (now < this.blockedUntil) return hit?.candles ?? null;
    if (this.limiter.pending > 2) return hit?.candles ?? null; // do not queue up chart requests
    const url =
      `${this.opts.baseUrl ?? 'https://api.geckoterminal.com/api/v2'}/networks/solana/pools/${encodeURIComponent(pool)}` +
      `/ohlcv/minute?aggregate=${tf}&limit=${limit}&currency=token`;
    try {
      const res = await request({
        upstream: 'geckoterminal',
        url,
        schema: OhlcvSchema,
        init: { headers: { accept: 'application/json' } },
        limiter: this.limiter,
        priority: Priority.Background,
        retries: 0,
        ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
      });
      const candles = res.data.attributes.ohlcv_list
        .map(([t, o, h, l, c, v]) => ({ t: Math.round(t!), o: o!, h: h!, l: l!, c: c!, v: v ?? null }))
        .filter((c) => c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0)
        .sort((a, b) => a.t - b.t);
      this.cache.set(key, { at: now, candles });
      if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value!);
      return candles;
    } catch (err) {
      // 429s arrive both as HTTP status and as an error body -> back off for a minute either way.
      this.blockedUntil = now + 60_000;
      void err;
      return hit?.candles ?? null;
    }
  }
}
