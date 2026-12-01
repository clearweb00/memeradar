/**
 * SQLite storage via Node's built-in `node:sqlite` (no native npm module, so
 * the same code runs under Electron's utilityProcess and plain Node on a VPS).
 * Schema changes are append-only migrations tracked in `schema_migrations`.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'base',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT
      );
      CREATE INDEX idx_events_ts ON events(ts);
      CREATE TABLE fx_rates (
        date TEXT NOT NULL,
        pair TEXT NOT NULL,
        rate REAL NOT NULL,
        source TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (date, pair)
      );
      CREATE TABLE token_meta (
        mint TEXT PRIMARY KEY,
        symbol TEXT,
        name TEXT,
        decimals INTEGER,
        verified INTEGER,
        token_program TEXT,
        fetched_at TEXT NOT NULL
      );
      CREATE TABLE wallet_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        wallet TEXT NOT NULL,
        role TEXT NOT NULL,
        ts TEXT NOT NULL,
        sol_lamports TEXT NOT NULL,
        total_usd REAL,
        total_eur REAL,
        data TEXT NOT NULL
      );
      CREATE INDEX idx_wallet_snapshots_wallet_ts ON wallet_snapshots(wallet, ts);
    `,
  },
  {
    version: 2,
    name: 'wallet_value_history',
    sql: `
      CREATE TABLE wallet_value_history (
        wallet TEXT NOT NULL,
        ts INTEGER NOT NULL,
        total_usd REAL NOT NULL,
        total_eur REAL,
        sol_ui REAL NOT NULL,
        PRIMARY KEY (wallet, ts)
      );
    `,
  },
  {
    version: 3,
    name: 'bot_paper',
    sql: `
      CREATE TABLE seen_tokens (
        mint TEXT PRIMARY KEY,
        symbol TEXT,
        name TEXT,
        source TEXT NOT NULL,
        launchpad TEXT,
        creator TEXT,
        first_seen_at TEXT NOT NULL
      );
      CREATE TABLE candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mint TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        symbol TEXT,
        name TEXT,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT,
        reason TEXT,
        score REAL,
        score_parts TEXT NOT NULL DEFAULT '[]',
        filters TEXT NOT NULL DEFAULT '[]',
        features TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        decided_at TEXT,
        UNIQUE (mint, strategy_id)
      );
      CREATE INDEX idx_candidates_created ON candidates(created_at);
      CREATE TABLE paper_wallets (
        strategy_id TEXT PRIMARY KEY,
        start_sol REAL NOT NULL,
        cash_sol REAL NOT NULL,
        created_at TEXT NOT NULL,
        halted_reason TEXT,
        halted_day TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        strategy_id TEXT NOT NULL,
        mint TEXT NOT NULL,
        symbol TEXT,
        decimals INTEGER NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        qty REAL NOT NULL,
        qty_open REAL NOT NULL,
        cost_sol REAL NOT NULL,
        entry_price_sol REAL NOT NULL,
        high_price_sol REAL NOT NULL,
        last_high_at TEXT NOT NULL,
        last_price_sol REAL,
        last_price_at TEXT,
        last_liquidity_usd REAL,
        entry_liquidity_usd REAL,
        exit_cost_pct REAL NOT NULL,
        tp1_done INTEGER NOT NULL DEFAULT 0,
        proceeds_sol REAL NOT NULL DEFAULT 0,
        exit_reason TEXT,
        entry_reason TEXT,
        score REAL,
        features TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_positions_status ON positions(status);
      CREATE TABLE fills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position_id INTEGER NOT NULL REFERENCES positions(id),
        strategy_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        sol_amount REAL NOT NULL,
        price_sol REAL NOT NULL,
        fee_sol REAL NOT NULL,
        source TEXT NOT NULL,
        reason TEXT NOT NULL,
        pnl_pct REAL,
        sol_usd REAL,
        usd_per_eur REAL
      );
      CREATE INDEX idx_fills_ts ON fills(ts);
    `,
  },
  {
    version: 4,
    name: 'candles_events',
    sql: `
      CREATE TABLE candles_1m (
        mint TEXT NOT NULL,
        t INTEGER NOT NULL,
        o REAL NOT NULL,
        h REAL NOT NULL,
        l REAL NOT NULL,
        c REAL NOT NULL,
        n INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (mint, t)
      );
      ALTER TABLE seen_tokens ADD COLUMN pair_address TEXT;
      ALTER TABLE events ADD COLUMN mint TEXT;
      ALTER TABLE events ADD COLUMN strategy_id TEXT;
    `,
  },
  {
    version: 5,
    name: 'live_orders',
    sql: `
      CREATE TABLE live_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purpose TEXT NOT NULL,
        strategy_id TEXT,
        position_id INTEGER,
        side TEXT NOT NULL,
        mint TEXT NOT NULL,
        in_amount TEXT NOT NULL,
        request_id TEXT,
        status TEXT NOT NULL,
        signature TEXT,
        last_valid_block_height TEXT,
        out_amount TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_live_orders_status ON live_orders(status);
      ALTER TABLE positions ADD COLUMN token_program TEXT;
    `,
  },
];

export class Db {
  readonly raw: DatabaseSync;

  constructor(path: string, migrations: Migration[] = MIGRATIONS) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate(migrations);
  }

  get schemaVersion(): number {
    const row = this.raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
    return row.v ?? 0;
  }

  private migrate(migrations: Migration[]): void {
    this.raw.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
    );
    const current = this.schemaVersion;
    const pending = [...migrations].sort((a, b) => a.version - b.version).filter((m) => m.version > current);
    for (const m of pending) {
      this.transaction(() => {
        this.raw.exec(m.sql);
        this.raw
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(m.version, m.name, new Date().toISOString());
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.raw.close();
  }
}
