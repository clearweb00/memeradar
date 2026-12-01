import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createCore, type Core } from '../src/core.js';
import { generateApiToken } from '../src/api/server.js';
import { parsedTokenAccount, startMockRpc } from './helpers.js';

const ADDR = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const DEV_ORIGIN = 'http://127.0.0.1:5173';

let core: Core;
let base: string;
let token: string;
let dataDir: string;
let rpcClose: () => Promise<void>;
const logLines: string[] = [];

beforeAll(async () => {
  const rpc = await startMockRpc((method) =>
    method === 'getBalance'
      ? { result: { context: { slot: 1 }, value: 1_000_000_000 } }
      : { result: { context: { slot: 1 }, value: [parsedTokenAccount('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', '100000', 5)] } },
  );
  rpcClose = rpc.close;
  dataDir = mkdtempSync(join(tmpdir(), 'memeradar-api-'));
  token = generateApiToken();
  core = createCore({
    config: { dataDir, api: { allowedOrigins: [DEV_ORIGIN] }, log: { toFile: false } },
    apiToken: token,
    secrets: { rpcPrimaryUrl: rpc.url, jupiterApiKey: 'jup_SUPERSECRETKEY' },
    fetchFn: (async () => new Response('offline', { status: 503 })) as unknown as typeof fetch,
    logSinks: [{ write: (l) => logLines.push(l) }],
  });
  const { port } = await core.start();
  base = `http://127.0.0.1:${port}/api/v1`;
});

afterAll(async () => {
  await core.stop();
  await rpcClose();
  rmSync(dataDir, { recursive: true, force: true });
});

const auth = (t = token) => ({ authorization: `Bearer ${t}` });

describe('local API security', () => {
  it('rejects missing and wrong tokens', async () => {
    expect((await fetch(`${base}/health`)).status).toBe(401);
    expect((await fetch(`${base}/health`, { headers: auth('x'.repeat(64)) })).status).toBe(401);
    expect((await fetch(`${base}/health`, { headers: auth() })).status).toBe(200);
  });

  it('rejects foreign origins and non-loopback Host headers (DNS rebinding)', async () => {
    const r1 = await fetch(`${base}/health`, { headers: { ...auth(), origin: 'https://evil.example' } });
    expect(r1.status).toBe(403);
    const r2 = await fetch(`${base}/health`, { headers: { ...auth(), origin: DEV_ORIGIN } });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('access-control-allow-origin')).toBe(DEV_ORIGIN);
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const u = new URL(`${base}/health`);
      request({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { ...auth(), host: 'evil.example' } }, (res) =>
        resolve(res.statusCode ?? 0),
      ).end();
    });
    expect(status).toBe(403);
  });

  it('never returns secret values', async () => {
    const body = await (await fetch(`${base}/settings`, { headers: auth() })).text();
    expect(body).not.toContain('SUPERSECRET');
    expect(JSON.parse(body).secrets).toMatchObject({ jupiterApiKey: true, rpcPrimaryUrl: true, rpcSecondaryUrl: false });
  });

  it('rejects seed phrases for the main wallet and does not persist or log them', async () => {
    const r = await fetch(`${base}/settings/main-wallet`, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ address: SEED }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('SECRET_REJECTED');
    const s = await (await fetch(`${base}/settings`, { headers: auth() })).json();
    expect(s.mainWalletAddress).toBeNull();
    expect(logLines.join('\n')).not.toContain('abandon');
  });

  it('enforces JSON and the body size limit', async () => {
    const notJson = await fetch(`${base}/settings/main-wallet`, { method: 'PUT', headers: auth(), body: 'x' });
    expect(notJson.status).toBe(400);
    const big = await fetch(`${base}/settings/main-wallet`, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ address: 'a'.repeat(100_000) }),
    }).catch(() => null);
    expect(big === null || big.status === 413).toBe(true);
  });

  it('stores a valid address and serves the wallet overview', async () => {
    const r = await fetch(`${base}/settings/main-wallet`, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ address: ADDR }),
    });
    expect(r.status).toBe(200);
    const o = await (await fetch(`${base}/wallets/main?refresh=1`, { headers: auth() })).json();
    expect(o.address).toBe(ADDR);
    expect(o.sol.ui).toBe(1);
    expect(o.tokens).toHaveLength(1);
    const h = await (await fetch(`${base}/wallets/main/history?range=7d`, { headers: auth() })).json();
    expect(h).toMatchObject({ address: ADDR, range: '7d' });
    expect(Array.isArray(h.points)).toBe(true);
    expect((await fetch(`${base}/wallets/main/history?range=1y`, { headers: auth() })).status).toBe(400);
  });

  it('authenticates WebSocket clients via sub-protocol', async () => {
    const wsUrl = base.replace('http', 'ws') + '/stream';
    const denied = await new Promise<string>((resolve) => {
      const ws = new WebSocket(wsUrl, ['memeradar.v1', 'auth.wrong']);
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('error'));
      ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
    });
    expect(denied).toBe('401');
    const hello = await new Promise<{ type: string }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, ['memeradar.v1', `auth.${token}`]);
      ws.on('message', (m) => {
        resolve(JSON.parse(String(m)));
        ws.close();
      });
      ws.on('error', reject);
    });
    expect(hello.type).toBe('hello');
  });

  it('keeps secrets out of log output and the database file', () => {
    expect(logLines.join('\n')).not.toContain('SUPERSECRET');
    core.db.raw.exec('PRAGMA wal_checkpoint(FULL)');
    const dbBytes = readFileSync(join(dataDir, 'memeradar.sqlite'));
    expect(dbBytes.includes(Buffer.from('SUPERSECRET'))).toBe(false);
  });
});
