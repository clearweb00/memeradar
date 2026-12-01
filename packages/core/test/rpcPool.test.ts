import { address } from '@solana/kit';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger } from '../src/infra/logger.js';
import { AllEndpointsFailedError, endpointLabel, RpcPool } from '../src/solana/rpcPool.js';
import { startMockRpc } from './helpers.js';

const OWNER = address('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function server(handler: Parameters<typeof startMockRpc>[0]) {
  const s = await startMockRpc(handler);
  closers.push(s.close);
  return s;
}
const balance = (v: number) => () => ({ result: { context: { slot: 1 }, value: v } });

describe('RpcPool', () => {
  it('labels endpoints without leaking keys', () => {
    expect(endpointLabel('primär', 'https://mainnet.helius-rpc.com/?api-key=SECRET')).toBe('primär (mainnet.helius-rpc.com)');
  });

  it('fails over on HTTP 5xx and remembers the serving endpoint', async () => {
    const bad = await server(() => ({ status: 503 }));
    const good = await server(balance(42));
    const pool = new RpcPool(
      [
        { url: bad.url, label: 'bad' },
        { url: good.url, label: 'good' },
      ],
      { logger: nullLogger },
    );
    const res = await pool.rpc.getBalance(OWNER).send();
    expect(res.value).toBe(42n);
    expect(pool.lastUsed).toBe('good');
    expect(bad.calls).toHaveLength(1);
  });

  it('fails over on rate-limit JSON-RPC errors but not on deterministic errors', async () => {
    const limited = await server(() => ({ error: { code: -32429, message: 'rate limited' } }));
    const good = await server(balance(7));
    const pool = new RpcPool(
      [
        { url: limited.url, label: 'limited' },
        { url: good.url, label: 'good' },
      ],
      { logger: nullLogger },
    );
    expect((await pool.rpc.getBalance(OWNER).send()).value).toBe(7n);

    const invalid = await server(() => ({ error: { code: -32602, message: 'invalid params' } }));
    const other = await server(balance(1));
    const pool2 = new RpcPool(
      [
        { url: invalid.url, label: 'invalid' },
        { url: other.url, label: 'other' },
      ],
      { logger: nullLogger },
    );
    await expect(pool2.rpc.getBalance(OWNER).send()).rejects.toThrow();
    expect(other.calls).toHaveLength(0);
  });

  it('opens the circuit after repeated failures and skips the endpoint', async () => {
    let now = 0;
    const flaky = await server(() => ({ status: 500 }));
    const good = await server(balance(5));
    const pool = new RpcPool(
      [
        { url: flaky.url, label: 'flaky' },
        { url: good.url, label: 'good' },
      ],
      { logger: nullLogger, failureThreshold: 2, openMs: 10_000, now: () => now },
    );
    await pool.rpc.getBalance(OWNER).send();
    await pool.rpc.getBalance(OWNER).send();
    expect(flaky.calls).toHaveLength(2);
    await pool.rpc.getBalance(OWNER).send(); // circuit open -> good first
    expect(flaky.calls).toHaveLength(2);
    now = 20_000; // half-open again
    await pool.rpc.getBalance(OWNER).send();
    expect(flaky.calls).toHaveLength(3);
  });

  it('throws AllEndpointsFailedError with safe labels when everything is down', async () => {
    const a = await server(() => ({ status: 500 }));
    const pool = new RpcPool([{ url: `${a.url}/?api-key=SECRET`, label: 'a (127.0.0.1)' }], { logger: nullLogger });
    const err = await pool.rpc.getBalance(OWNER).send().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllEndpointsFailedError);
    expect(String((err as Error).message)).not.toContain('SECRET');
  });
});
