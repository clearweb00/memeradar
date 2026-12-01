import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, MIGRATIONS } from '../src/store/db.js';
import { FxRepo, SettingsRepo, TokenMetaRepo } from '../src/store/repos.js';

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
});
