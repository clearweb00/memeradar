import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, MIGRATIONS } from '../src/store/db.js';
import { FxRepo, SettingsRepo, TokenMetaRepo, WalletValueHistoryRepo } from '../src/store/repos.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'memeradar-db-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Db', () => {
  it('applies migrations once and is idempotent across reopen', () => {
    const path = join(tmp(), 'db', 'm.sqlite');
    const a = new Db(path);
    expect(a.schemaVersion).toBe(MIGRATIONS.at(-1)!.version);
    new SettingsRepo(a).set('k', { v: 1 });
    a.close();
    const b = new Db(path);
    expect(b.schemaVersion).toBe(MIGRATIONS.at(-1)!.version);
    expect(new SettingsRepo(b).get('k')).toEqual({ v: 1 });
    b.close();
  });

  it('rolls back a failing migration', () => {
    const path = join(tmp(), 'f.sqlite');
    expect(() => new Db(path, [...MIGRATIONS, { version: 99, name: 'bad', sql: 'CREATE TABLE x (a); SELECT * FROM missing_table;' }])).toThrow();
    const db = new Db(path);
    expect(db.schemaVersion).toBe(MIGRATIONS.at(-1)!.version);
    expect(() => db.raw.prepare('SELECT * FROM x').all()).toThrow();
    db.close();
  });

  it('repos round-trip', () => {
    const db = new Db(':memory:');
    const fx = new FxRepo(db);
    fx.upsert('EUR/USD', { date: '2026-11-30', rate: 1.08, source: 'EZB' });
    fx.upsert('EUR/USD', { date: '2026-12-01', rate: 1.09, source: 'EZB' });
    expect(fx.latest('EUR/USD')).toEqual({ date: '2026-12-01', rate: 1.09, source: 'EZB' });
    const meta = new TokenMetaRepo(db);
    meta.upsert({ mint: 'm1', symbol: 'AAA', name: 'A', decimals: 6, verified: true, tokenProgram: 't', fetchedAt: '2026-12-01T00:00:00Z' });
    expect(meta.getMany(['m1', 'm2']).get('m1')).toMatchObject({ symbol: 'AAA', verified: true });
    const settings = new SettingsRepo(db);
    settings.set('a', 'x');
    settings.delete('a');
    expect(settings.get('a')).toBeUndefined();
    db.close();
  });

  it('records value history with a minimum gap and buckets long ranges', () => {
    const db = new Db(':memory:');
    const h = new WalletValueHistoryRepo(db, 50_000);
    expect(h.record('w', { ts: 0, usd: 10, eur: 9, sol: 1 })).toBe(true);
    expect(h.record('w', { ts: 10_000, usd: 11, eur: 10, sol: 1 })).toBe(false); // too soon
    for (let i = 1; i <= 100; i++) h.record('w', { ts: i * 60_000, usd: 10 + i, eur: null, sol: 1 });
    expect(h.series('w', 0, 100 * 60_000, 1000)).toHaveLength(101);
    const coarse = h.series('w', 0, 100 * 60_000, 10);
    expect(coarse.length).toBeLessThanOrEqual(11);
    expect(coarse.at(-1)!.ts).toBe(100 * 60_000);
    expect(h.series('other', 0, 1e12)).toEqual([]);
    // A young history inside a long range keeps its individual points.
    const y = new WalletValueHistoryRepo(db, 50_000);
    const t0 = 10 * 24 * 3600_000;
    y.record('young', { ts: t0, usd: 1, eur: 1, sol: 1 });
    y.record('young', { ts: t0 + 60_000, usd: 2, eur: 2, sol: 1 });
    expect(y.series('young', t0 + 60_000 - 24 * 3600_000, t0 + 60_000)).toHaveLength(2);
    expect(h.firstTs('w')).toBe(0);
    db.close();
  });
});
