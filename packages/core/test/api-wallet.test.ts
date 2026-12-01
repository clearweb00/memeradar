import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/core.js';
import { generateApiToken } from '../src/api/server.js';
import { startMockRpc } from './helpers.js';

const PW = 'mein-langes-bot-passwort';
const MAIN = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

let core: Core;
let base: string;
let token: string;
let dataDir: string;
let rpcClose: () => Promise<void>;
const logs: string[] = [];

beforeAll(async () => {
  const rpc = await startMockRpc((method) =>
    method === 'getBalance' ? { result: { context: { slot: 1 }, value: 250_000_000 } } : { result: { context: { slot: 1 }, value: [] } },
  );
  rpcClose = rpc.close;
  dataDir = mkdtempSync(join(tmpdir(), 'memeradar-wallet-'));
  token = generateApiToken();
  core = createCore({
    config: { dataDir, log: { toFile: false } },
    apiToken: token,
    secrets: { rpcPrimaryUrl: rpc.url },
    fetchFn: (async () => new Response('offline', { status: 503 })) as unknown as typeof fetch,
    logSinks: [{ write: (l) => logs.push(l) }],
    disableFeed: true,
  });
  base = `http://127.0.0.1:${(await core.start()).port}/api/v1`;
});

afterAll(async () => {
  await core.stop();
  await rpcClose();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, method = 'POST') =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });

describe('bot wallet API', () => {
  let backup = '';
  let botAddress = '';

  it('creates the wallet once and shows the backup only in that response', async () => {
    expect((await post('/wallet/bot/create', { password: 'kurz' })).status).toBe(400);
    const r = await post('/wallet/bot/create', { password: PW });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { address: string; backupSecret: string };
    backup = body.backupSecret;
    botAddress = body.address;
    expect(backup.length).toBeGreaterThan(80);
    expect((await post('/wallet/bot/create', { password: PW })).status).toBe(409);
    const status = await (await get('/wallet/bot')).text();
    expect(status).not.toContain(backup);
    expect(JSON.parse(status)).toMatchObject({ exists: true, unlocked: true, address: botAddress, solBalance: 0.25, mode: 'PAPER' });
  });

  it('locks/unlocks with the password and rejects wrong passwords', async () => {
    expect((await (await post('/wallet/bot/lock', {})).json()).unlocked).toBe(false);
    const wrong = await post('/wallet/bot/unlock', { password: 'falsches-passwort-123' });
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).error.code).toBe('WRONG_PASSWORD');
    expect((await (await post('/wallet/bot/unlock', { password: PW })).json()).unlocked).toBe(true);
  });

  it('sets the withdrawal whitelist immediately once, then delays changes by 24 h', async () => {
    const first = await (await post('/wallet/bot/whitelist', { address: MAIN, password: PW }, 'PUT')).json();
    expect(first.whitelist).toEqual({ active: MAIN, pending: null, activatesAt: null });
    const self = await post('/wallet/bot/whitelist', { address: botAddress, password: PW }, 'PUT');
    expect(self.status).toBe(400);
    const other = 'So11111111111111111111111111111111111111112';
    const changed = await (await post('/wallet/bot/whitelist', { address: other, password: PW }, 'PUT')).json();
    expect(changed.whitelist.active).toBe(MAIN);
    expect(changed.whitelist.pending).toBe(other);
    expect(Date.parse(changed.whitelist.activatesAt) - Date.now()).toBeGreaterThan(23.9 * 3600_000);
    const cancelled = await (await post('/wallet/bot/whitelist/cancel', {})).json();
    expect(cancelled.whitelist.pending).toBeNull();
    expect((await post('/wallet/bot/whitelist', { address: MAIN, password: 'falsch-falsch-falsch' }, 'PUT')).status).toBe(403);
  });

  it('exports the backup only with the password', async () => {
    expect((await post('/wallet/bot/export', { password: 'falsch-falsch-falsch' })).status).toBe(403);
    expect((await (await post('/wallet/bot/export', { password: PW })).json()).backupSecret).toBe(backup);
  });

  it('refuses LIVE mode without acknowledgement, password and a passed gate', async () => {
    expect((await post('/bot/mode', { mode: 'LIVE' })).status).toBe(400);
    expect((await post('/bot/mode', { mode: 'LIVE', acknowledge: true, password: 'falsch-falsch-falsch' })).status).toBe(403);
    const r = await post('/bot/mode', { mode: 'LIVE', acknowledge: true, password: PW });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toContain('LIVE-Gate');
    const st = await (await get('/wallet/bot')).json();
    expect(st.gates.every((g: { passed: boolean }) => !g.passed)).toBe(true);
    expect(st.liveLimits).toEqual({ perTradeSol: 0.02, maxExposureSol: 0.5, testSwapSol: 0.01 });
  });

  it('emergency stop works without a wallet password', async () => {
    const r = await post('/bot/emergency', { sellAll: false });
    expect((await r.json()).state).toBe('stopped');
  });

  it('never writes the password or the secret key in plaintext anywhere', async () => {
    const all = logs.join('\n');
    expect(all).not.toContain(PW);
    expect(all).not.toContain(backup);
    for (const f of readdirSync(dataDir, { recursive: true }) as string[]) {
      const p = join(dataDir, f);
      let content: Buffer;
      try {
        content = readFileSync(p);
      } catch {
        continue;
      }
      expect(content.includes(Buffer.from(PW))).toBe(false);
      expect(content.includes(Buffer.from(backup))).toBe(false);
    }
  });

  it('refuses to import the main wallet as bot wallet (fresh core, same whitelist)', async () => {
    // Import is only possible without an existing vault -> separate data dir.
    const dir = mkdtempSync(join(tmpdir(), 'memeradar-imp-'));
    const t = generateApiToken();
    const c = createCore({ config: { dataDir: dir, log: { toFile: false } }, apiToken: t, logSinks: [], disableFeed: true, fetchFn: (async () => new Response('x', { status: 503 })) as unknown as typeof fetch });
    const b = `http://127.0.0.1:${(await c.start()).port}/api/v1`;
    try {
      const h = { authorization: `Bearer ${t}`, 'content-type': 'application/json' };
      // Register the bot address of the other core as "main wallet" and try to import its key.
      await fetch(`${b}/settings/main-wallet`, { method: 'PUT', headers: h, body: JSON.stringify({ address: botAddress }) });
      const r = await fetch(`${b}/wallet/bot/import`, { method: 'POST', headers: h, body: JSON.stringify({ secret: backup, password: PW }) });
      expect(r.status).toBe(400);
      expect((await r.json()).error.message).toContain('HAUPTWALLET');
    } finally {
      await c.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
