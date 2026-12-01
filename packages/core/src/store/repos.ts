import type { WalletOverview } from '@memeradar/shared';
import type { Db } from './db.js';

/** Non-secret key/value settings. Secrets must never be written here. */
export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get<T>(key: string): T | undefined {
    const row = this.db.raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  set(key: string, value: unknown): void {
    this.db.raw
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  delete(key: string): void {
    this.db.raw.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}

export interface FxRate {
  date: string;
  rate: number;
  source: string;
}

export class FxRepo {
  constructor(private readonly db: Db) {}

  upsert(pair: string, fx: FxRate): void {
    this.db.raw
      .prepare(
        `INSERT INTO fx_rates (date, pair, rate, source, fetched_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(date, pair) DO UPDATE SET rate = excluded.rate, source = excluded.source, fetched_at = excluded.fetched_at`,
      )
      .run(fx.date, pair, fx.rate, fx.source, new Date().toISOString());
  }

  latest(pair: string): FxRate | undefined {
    return this.db.raw
      .prepare('SELECT date, rate, source FROM fx_rates WHERE pair = ? ORDER BY date DESC LIMIT 1')
      .get(pair) as FxRate | undefined;
  }
}

export interface TokenMeta {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  verified: boolean | null;
  tokenProgram: string | null;
  fetchedAt: string;
}

export class TokenMetaRepo {
  constructor(private readonly db: Db) {}

  getMany(mints: string[]): Map<string, TokenMeta> {
    const out = new Map<string, TokenMeta>();
    const stmt = this.db.raw.prepare(
      'SELECT mint, symbol, name, decimals, verified, token_program, fetched_at FROM token_meta WHERE mint = ?',
    );
    for (const mint of mints) {
      const r = stmt.get(mint) as
        | { mint: string; symbol: string | null; name: string | null; decimals: number | null; verified: number | null; token_program: string | null; fetched_at: string }
        | undefined;
      if (r) {
        out.set(mint, {
          mint: r.mint,
          symbol: r.symbol,
          name: r.name,
          decimals: r.decimals,
          verified: r.verified === null ? null : r.verified === 1,
          tokenProgram: r.token_program,
          fetchedAt: r.fetched_at,
        });
      }
    }
    return out;
  }

  upsert(meta: TokenMeta): void {
    this.db.raw
      .prepare(
        `INSERT INTO token_meta (mint, symbol, name, decimals, verified, token_program, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mint) DO UPDATE SET symbol = excluded.symbol, name = excluded.name, decimals = excluded.decimals,
           verified = excluded.verified, token_program = excluded.token_program, fetched_at = excluded.fetched_at`,
      )
      .run(
        meta.mint,
        meta.symbol,
        meta.name,
        meta.decimals,
        meta.verified === null ? null : meta.verified ? 1 : 0,
        meta.tokenProgram,
        meta.fetchedAt,
      );
  }
}

export interface ValuePoint {
  ts: number; // ms
  usd: number;
  eur: number | null;
  sol: number;
}

/** Compact time series of wallet value (one row per refresh, >= minGapMs apart). */
export class WalletValueHistoryRepo {
  constructor(
    private readonly db: Db,
    private readonly minGapMs = 50_000,
  ) {}

  /** Inserts a point unless the previous one is younger than `minGapMs`. Returns true if stored. */
  record(wallet: string, p: ValuePoint): boolean {
    const last = this.db.raw.prepare('SELECT MAX(ts) AS ts FROM wallet_value_history WHERE wallet = ?').get(wallet) as {
      ts: number | null;
    };
    if (last.ts !== null && p.ts - last.ts < this.minGapMs) return false;
    this.db.raw
      .prepare('INSERT OR REPLACE INTO wallet_value_history (wallet, ts, total_usd, total_eur, sol_ui) VALUES (?, ?, ?, ?, ?)')
      .run(wallet, p.ts, p.usd, p.eur, p.sol);
    return true;
  }

  /**
   * Points in [fromMs, toMs], averaged into at most `maxPoints` time buckets so
   * long ranges stay light for the UI.
   */
  series(wallet: string, rangeFromMs: number, toMs: number, maxPoints = 300): ValuePoint[] {
    // Bucket over the span that actually has data, so a young history is not
    // collapsed into a single bucket of a long range.
    const first = this.firstTs(wallet);
    const fromMs = first === null ? rangeFromMs : Math.max(rangeFromMs, first);
    const bucketMs = Math.max(1, Math.ceil((toMs - fromMs + 1) / maxPoints));
    const rows = this.db.raw
      .prepare(
        `SELECT MAX(ts) AS ts, AVG(total_usd) AS usd, AVG(total_eur) AS eur, AVG(sol_ui) AS sol
         FROM wallet_value_history
         WHERE wallet = ? AND ts >= ? AND ts <= ?
         GROUP BY CAST((ts - ?) / ? AS INTEGER)
         ORDER BY ts`,
      )
      .all(wallet, fromMs, toMs, fromMs, bucketMs) as { ts: number; usd: number; eur: number | null; sol: number }[];
    return rows.map((r) => ({ ts: r.ts, usd: r.usd, eur: r.eur, sol: r.sol }));
  }

  firstTs(wallet: string): number | null {
    const r = this.db.raw.prepare('SELECT MIN(ts) AS ts FROM wallet_value_history WHERE wallet = ?').get(wallet) as { ts: number | null };
    return r.ts;
  }
}

export class WalletSnapshotRepo {
  constructor(private readonly db: Db) {}

  insert(role: 'main' | 'bot', overview: WalletOverview): void {
    this.db.raw
      .prepare(
        `INSERT INTO wallet_snapshots (wallet, role, ts, sol_lamports, total_usd, total_eur, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        overview.address,
        role,
        overview.updatedAt,
        overview.sol.lamports,
        overview.totals.usd,
        overview.totals.eur,
        JSON.stringify(overview),
      );
  }

  latest(wallet: string): WalletOverview | undefined {
    const r = this.db.raw
      .prepare('SELECT data FROM wallet_snapshots WHERE wallet = ? ORDER BY id DESC LIMIT 1')
      .get(wallet) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as WalletOverview) : undefined;
  }

  count(wallet: string): number {
    const r = this.db.raw.prepare('SELECT COUNT(*) AS n FROM wallet_snapshots WHERE wallet = ?').get(wallet) as { n: number };
    return r.n;
  }
}
