import { describe, expect, it } from 'vitest';
import { createLogger, redact, REDACTED } from './logger.js';

const FAKE_SECRET_B58 = '2AXDGYSE4f2sz7tvMMzyHvUfcoJmxudvdhBcmiUSo6ijwfYmfZYsKRxboQMPh3R4kUhXRVdtSXFXMheka4Rc4P2';
const SEED_12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('redact', () => {
  it('redacts secret-named keys at any depth', () => {
    const out = redact({
      apiKey: 'jup_abc',
      nested: { privateKey: 'x', password: 'p', authorization: 'Bearer t', jupiterApiKey: 'k' },
      list: [{ secret: 's' }],
    }) as Record<string, any>;
    expect(out.apiKey).toBe(REDACTED);
    expect(out.nested).toEqual({ privateKey: REDACTED, password: REDACTED, authorization: REDACTED, jupiterApiKey: REDACTED });
    expect(out.list[0].secret).toBe(REDACTED);
  });

  it('keeps harmless keys that merely contain "token"', () => {
    const out = redact({ tokens: [{ mint: 'abc' }], tokenProgram: 'spl-token' }) as Record<string, any>;
    expect(out.tokens).toEqual([{ mint: 'abc' }]);
    expect(out.tokenProgram).toBe('spl-token');
  });

  it('redacts API keys inside URLs (query and path)', () => {
    expect(redact('https://mainnet.helius-rpc.com/?api-key=1234-abcd')).toBe(`https://mainnet.helius-rpc.com/?api-key=${REDACTED}`);
    expect(redact('wss://pumpportal.fun/api/data?api-key=XYZ&x=1')).toBe(`wss://pumpportal.fun/api/data?api-key=${REDACTED}&x=1`);
    expect(redact('https://solana-mainnet.quiknode.pro/abcdef0123456789abcdef0123/')).toBe(
      `https://solana-mainnet.quiknode.pro/${REDACTED}/`,
    );
  });

  it('redacts private keys, key arrays and seed phrases inside free text', () => {
    expect(redact(`key=${FAKE_SECRET_B58} end`)).toBe(`key=${REDACTED} end`);
    expect(redact(`[${Array.from({ length: 64 }, () => 7).join(',')}]`)).toBe(REDACTED);
    // Over-redaction of adjacent words is acceptable; leaking any seed word is not.
    const seedOut = redact(`Fehler: ${SEED_12}`) as string;
    expect(seedOut).toContain(REDACTED);
    expect(seedOut).not.toMatch(/abandon|about/);
  });

  it('keeps transaction signatures in signature fields', () => {
    expect(redact({ signature: FAKE_SECRET_B58 })).toEqual({ signature: FAKE_SECRET_B58 });
  });

  it('handles errors, bigint, bytes and cycles', () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    const out = redact({ err: new Error(`failed ?api-key=abc`), n: 5n, b: new Uint8Array(64), cyc }) as Record<string, any>;
    expect(out.err.message).toBe(`failed ?api-key=${REDACTED}`);
    expect(out.n).toBe('5');
    expect(out.b).toBe('[64 bytes]');
    expect(out.cyc.self).toBe('[CIRCULAR]');
  });
});

describe('createLogger', () => {
  it('writes JSON lines, honours level and redacts fields', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'info', sinks: [{ write: (l) => lines.push(l) }], now: () => new Date(0) });
    log.debug('hidden');
    log.child({ mod: 'rpc' }).info('connected', { url: 'https://x.io/?api-key=secret123' });
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]!);
    expect(rec).toMatchObject({ level: 'info', msg: 'connected', mod: 'rpc', ts: '1970-01-01T00:00:00.000Z' });
    expect(lines[0]).not.toContain('secret123');
  });
});
