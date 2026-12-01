/**
 * Contract tests: our schemas must accept REAL responses recorded from the
 * live APIs on 2026-12-01 (fixtures/api). If an API changes shape, re-record
 * the fixture and these tests show exactly what broke.
 */
import { describe, expect, it } from 'vitest';
import { parseEcbDaily } from '../src/market/fx.js';
import { PriceV3Schema, TokenInfoSchema } from '../src/market/jupiter.js';
import { fixture } from './helpers.js';

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const WSOL = 'So11111111111111111111111111111111111111112';

describe('API contracts (live fixtures)', () => {
  it('Jupiter Price V3', () => {
    const parsed = PriceV3Schema.parse(JSON.parse(fixture('jupiter-price-v3.sol-bonk.json')));
    expect(parsed[WSOL]?.usdPrice).toBeGreaterThan(0);
    expect(parsed[BONK]?.decimals).toBe(5);
  });

  it('Jupiter Tokens V2 search', () => {
    const list = JSON.parse(fixture('jupiter-tokens-search.bonk.json')) as unknown[];
    const info = TokenInfoSchema.parse(list[0]);
    expect(info).toMatchObject({ id: BONK, symbol: 'Bonk', decimals: 5 });
    expect(info.audit?.mintAuthorityDisabled).toBe(true);
  });

  it('ECB daily reference rates', () => {
    const fx = parseEcbDaily(fixture('ecb-eurofxref-daily.xml'));
    expect(fx).toEqual({ date: '2026-12-01', rate: 1.0907, source: 'EZB-Referenzkurs' });
  });

  it('rejects ECB payloads without a plausible USD rate', () => {
    expect(() => parseEcbDaily('<x/>')).toThrow();
    expect(() => parseEcbDaily("<Cube time='2026-01-01'><Cube currency='USD' rate='99'/>")).toThrow('implausible');
  });

  it('Jupiter /order quote-only response has the fields M4 relies on', () => {
    const q = JSON.parse(fixture('jupiter-order-quote.sol-bonk.json')) as Record<string, unknown>;
    for (const k of ['requestId', 'outAmount', 'priceImpact', 'feeBps', 'router', 'swapType']) expect(q).toHaveProperty(k);
    expect(q.transaction).toBeNull(); // no taker => quote only
  });

  it('RugCheck summary/report and DexScreener contain the fields M2 relies on', () => {
    const sum = JSON.parse(fixture('rugcheck-summary.bonk.json')) as Record<string, unknown>;
    for (const k of ['score', 'score_normalised', 'risks', 'lpLockedPct', 'tokenProgram']) expect(sum).toHaveProperty(k);
    const rep = JSON.parse(fixture('rugcheck-report.bonk.json')) as Record<string, unknown>;
    for (const k of ['mintAuthority', 'freezeAuthority', 'topHolders', 'markets', 'graphInsidersDetected', 'rugged', 'creator'])
      expect(rep).toHaveProperty(k);
    const pairs = JSON.parse(fixture('dexscreener-tokens.bonk.json')) as Record<string, any>[];
    expect(pairs[0]).toHaveProperty('txns.m5.buys');
    expect(pairs[0]).toHaveProperty('liquidity.usd');
  });
});
