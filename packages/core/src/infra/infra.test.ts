import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from './config.js';
import { request, serverBackoffUntil, UpstreamError } from './http.js';
import { Priority, RateLimiter } from './rateLimiter.js';
import { SecretsHolder } from './secrets.js';
import { z } from 'zod';

describe('config', () => {
  it('applies defaults and forces loopback', () => {
    const c = parseConfig({ dataDir: '/tmp/x' });
    expect(c.api.host).toBe('127.0.0.1');
    expect(c.api.port).toBe(0);
    expect(c.wallet.refreshIntervalMs).toBe(60_000);
    expect(c.endpoints.jupiterBaseUrl).toBe('https://api.jup.ag');
  });
  it('rejects a non-loopback host and invalid values', () => {
    expect(() => parseConfig({ dataDir: '/tmp/x', api: { host: '0.0.0.0' as '127.0.0.1' } })).toThrow();
    expect(() => parseConfig({ dataDir: '' })).toThrow();
    expect(() => parseConfig({ dataDir: '/x', wallet: { refreshIntervalMs: 5 } })).toThrow();
  });
});

describe('SecretsHolder', () => {
  it('stores only known names, reports status and never serializes values', () => {
    const s = new SecretsHolder();
    const changes: string[][] = [];
    s.onChange((c) => changes.push(c));
    s.replaceAll({ jupiterApiKey: ' jup_x ', bogus: 'y', rpcPrimaryUrl: '' });
    expect(s.get('jupiterApiKey')).toBe('jup_x');
    expect(s.status()).toEqual({ rpcPrimaryUrl: false, rpcSecondaryUrl: false, jupiterApiKey: true, pumpPortalApiKey: false, telegramBotToken: false });
    expect(JSON.stringify({ s })).not.toContain('jup_x');
    expect(changes).toEqual([['jupiterApiKey']]);
    s.replaceAll({ jupiterApiKey: 'jup_x' });
    expect(changes).toHaveLength(1); // unchanged -> no event
  });
});

describe('RateLimiter', () => {
  afterEach(() => vi.useRealTimers());

  it('limits per window and serves higher priority first', async () => {
    vi.useFakeTimers();
    let now = 0;
    const rl = new RateLimiter('t', 2, 1000, () => now);
    const order: string[] = [];
    const run = (name: string, p: Priority) => rl.acquire(p).then(() => order.push(name));
    const all = [run('bg1', Priority.Background), run('bg2', Priority.Background), run('bg3', Priority.Background), run('exit', Priority.Exit)];
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['bg1', 'bg2']);
    now = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(all.slice(0, 2));
    expect(order.slice(2)).toEqual(['exit', 'bg3']);
  });

  it('honours server pauses', async () => {
    vi.useFakeTimers();
    let now = 0;
    const rl = new RateLimiter('t', 10, 1000, () => now);
    rl.pauseUntil(5000);
    let done = false;
    void rl.acquire().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    now = 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(done).toBe(true);
  });

  it('rejects aborted waiters', async () => {
    const rl = new RateLimiter('t', 1, 60_000);
    await rl.acquire();
    const ac = new AbortController();
    const p = rl.acquire(Priority.Background, ac.signal);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(rl.pending).toBe(0);
  });
});

describe('http request', () => {
  it('parses Retry-After and x-ratelimit-reset', () => {
    expect(serverBackoffUntil(new Headers({ 'retry-after': '3' }), 1000)).toBe(4000);
    expect(serverBackoffUntil(new Headers({ 'x-ratelimit-reset': '1796148540' }), 0)).toBe(1796148540_000);
    expect(serverBackoffUntil(new Headers({}), 0)).toBeNull();
  });

  it('retries 429/5xx, pauses the limiter and validates the body', async () => {
    const responses = [
      new Response('busy', { status: 429, headers: { 'retry-after': '0' } }),
      new Response('err', { status: 503 }),
      Response.json({ value: 42 }),
    ];
    const fetchFn = vi.fn(async () => responses.shift()!);
    const limiter = new RateLimiter('t', 100, 1000);
    const pause = vi.spyOn(limiter, 'pauseUntil');
    const out = await request({ upstream: 'x', url: 'https://x', fetchFn, limiter, schema: z.object({ value: z.number() }), retries: 2 });
    expect(out).toEqual({ value: 42 });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalled();
  });

  it('does not retry 4xx and reports schema mismatches', async () => {
    const f404 = vi.fn(async () => new Response('nope', { status: 404 }));
    await expect(request({ upstream: 'x', url: 'https://x', fetchFn: f404 })).rejects.toMatchObject({ status: 404, retryable: false });
    expect(f404).toHaveBeenCalledTimes(1);
    const fBad = vi.fn(async () => Response.json({ value: 'str' }));
    await expect(request({ upstream: 'x', url: 'https://x', fetchFn: fBad, schema: z.object({ value: z.number() }) })).rejects.toBeInstanceOf(UpstreamError);
  });

  it('gives up after retries on network errors', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(request({ upstream: 'x', url: 'https://x', fetchFn: f, retries: 1 })).rejects.toMatchObject({ retryable: true });
    expect(f).toHaveBeenCalledTimes(2);
  });
});
