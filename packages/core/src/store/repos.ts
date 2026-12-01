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
