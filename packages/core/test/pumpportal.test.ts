import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { parsePumpPortalMessage, PumpPortalFeed, type MigrationEvent, type NewTokenEvent } from '../src/feeds/pumpportal.js';
import { nullLogger } from '../src/infra/logger.js';

describe('parsePumpPortalMessage', () => {
  it('classifies create, trade and migration messages and ignores acks', () => {
    expect(parsePumpPortalMessage('{"message":"Successfully subscribed to keys."}').kind).toBe('other');
    expect(parsePumpPortalMessage('not json').kind).toBe('other');
    const create = parsePumpPortalMessage(JSON.stringify({ mint: 'M1', txType: 'create', symbol: 'AAA', name: 'A', traderPublicKey: 'C', pool: 'pump', marketCapSol: 30 }));
    expect(create).toEqual({ kind: 'newToken', data: { mint: 'M1', symbol: 'AAA', name: 'A', creator: 'C', pool: 'pump', marketCapSol: 30 } });
    expect(parsePumpPortalMessage(JSON.stringify({ mint: 'M1', txType: 'buy', solAmount: 1, tokenAmount: 5, traderPublicKey: 'T' })).kind).toBe('trade');
    expect(parsePumpPortalMessage(JSON.stringify({ mint: 'M2', txType: 'migrate', pool: 'pump-amm', signature: 'S' }))).toEqual({
      kind: 'migration',
      data: { mint: 'M2', pool: 'pump-amm', signature: 'S' },
    });
    expect(parsePumpPortalMessage(JSON.stringify({ mint: 'M3', signature: 'S' })).kind).toBe('migration');
  });
});

describe('PumpPortalFeed', () => {
  let wss: WebSocketServer | null = null;
  let feed: PumpPortalFeed | null = null;
  afterEach(async () => {
    feed?.stop();
    await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
    wss = null;
  });

  it('uses one connection, subscribes, delivers events, reconnects and resubscribes', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;
    const connections: WebSocket[] = [];
    const received: unknown[] = [];
    const urls: string[] = [];
    wss.on('connection', (ws, req) => {
      connections.push(ws);
      urls.push(req.url ?? '');
      ws.on('message', (m) => received.push(JSON.parse(String(m))));
    });
    const migrations: MigrationEvent[] = [];
    const created: NewTokenEvent[] = [];
    feed = new PumpPortalFeed({
      url: `ws://127.0.0.1:${port}/api/data`,
      getApiKey: () => 'KEY123',
      logger: nullLogger,
      wantNewTokens: () => true,
      onNewToken: (e) => created.push(e),
      onMigration: (e) => migrations.push(e),
    });
    feed.start();
    feed.start(); // idempotent: still one connection
    await waitFor(() => received.length >= 2);
    expect(connections).toHaveLength(1);
    expect(urls[0]).toBe('/api/data?api-key=KEY123');
    expect(received).toEqual(expect.arrayContaining([{ method: 'subscribeMigration' }, { method: 'subscribeNewToken' }]));

    expect(feed.subscribeTrades(['T1', 'T2'])).toBe(true);
    await waitFor(() => received.some((m) => (m as { method: string }).method === 'subscribeTokenTrade'));

    connections[0]!.send(JSON.stringify({ mint: 'NEW1', txType: 'create', symbol: 'N' }));
    connections[0]!.send(JSON.stringify({ mint: 'MIG1', txType: 'migrate', pool: 'pump-amm' }));
    await waitFor(() => migrations.length === 1 && created.length === 1);
    expect(feed.status().connected).toBe(true);

    // Server drops the connection -> client reconnects and resubscribes (incl. trade keys).
    received.length = 0;
    connections[0]!.terminate();
    await waitFor(() => connections.length === 2 && received.length >= 3, 5000);
    expect(received).toEqual(expect.arrayContaining([{ method: 'subscribeMigration' }, { method: 'subscribeTokenTrade', keys: ['T1', 'T2'] }]));
    expect(feed.status().reconnects).toBe(1);
  });

  it('does not use metered trade streams without an API key', () => {
    feed = new PumpPortalFeed({ getApiKey: () => undefined, logger: nullLogger, wantNewTokens: () => false, onNewToken: () => {}, onMigration: () => {} });
    expect(feed.subscribeTrades(['X'])).toBe(false);
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}
