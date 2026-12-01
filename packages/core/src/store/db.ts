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
