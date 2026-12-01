/**
 * M3: candles, GeckoTerminal adapter, notifications (toast + Telegram),
 * event log and token detail/chart views.
 */
import { describe, expect, it, vi } from 'vitest';
import { PaperStore } from '../src/bot/paperStore.js';
import { DEFAULT_STRATEGIES } from '../src/bot/strategy.js';
import { TokenService } from '../src/bot/tokenService.js';
import { createLogger } from '../src/infra/logger.js';
import { SecretsHolder } from '../src/infra/secrets.js';
import { aggregate, CandleStore, GeckoTerminalClient, mergeCandles } from '../src/market/candles.js';
import { DexScreenerClient, WSOL } from '../src/market/dexscreener.js';
import { RugCheckClient } from '../src/market/rugcheck.js';
import { EventLog, Notifier } from '../src/notify/notifier.js';
import { Db } from '../src/store/db.js';
import { SettingsRepo } from '../src/store/repos.js';
import { fixture } from './helpers.js';

const MINT = '2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM';
const POOL = 'Fe7bpDYCs74GqiCUF14HwgUMToPKV1d9mDYVX5BTohFr';

describe('candles', () => {
  it('folds price snapshots into 1-minute OHLC candles', () => {
    const c = new CandleStore(new Db(':memory:'));
    const t0 = Date.UTC(2026, 11, 1, 12, 0, 5);
    c.record(MINT, t0, 1.0);
    c.record(MINT, t0 + 10_000, 1.4);
    c.record(MINT, t0 + 20_000, 0.9);
    c.record(MINT, t0 + 30_000, 1.1);
    c.record(MINT, t0 + 65_000, 1.2); // next minute
    c.record(MINT, t0, 0); // ignored
    const list = c.oneMinute(MINT, 0);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ t: Math.floor(t0 / 60_000) * 60, o: 1.0, h: 1.4, l: 0.9, c: 1.1 });
    expect(list[1]).toMatchObject({ o: 1.2, c: 1.2 });
  });

  it('aggregates to 5-minute candles and merges history with own candles', () => {
    const one = [0, 60, 120, 300, 360].map((t, i) => ({ t, o: i + 1, h: i + 1.5, l: i + 0.5, c: i + 1.2, v: 10 }));
    const five = aggregate(one, 5);
    expect(five).toEqual([
      { t: 0, o: 1, h: 3.5, l: 0.5, c: 3.2, v: 30 },
      { t: 300, o: 4, h: 5.5, l: 3.5, c: 5.2, v: 20 },
    ]);
    const merged = mergeCandles([{ t: 0, o: 9, h: 9, l: 9, c: 9, v: 1 }], five);
    expect(merged[0]!.o).toBe(9); // history wins where both exist
    expect(merged).toHaveLength(2);
  });
});

describe('GeckoTerminalClient', () => {
  it('parses the real OHLCV response (price in SOL), caches, and backs off on rate limits', async () => {
    let calls = 0;
    let mode: 'ok' | 'limited' = 'ok';
    const fetchFn = vi.fn(async () => {
      calls++;
      if (mode === 'limited') {
        return Response.json({ status: { error_code: 429, error_message: "You've exceeded the Rate Limit." } });
      }
      return new Response(fixture('geckoterminal-ohlcv-minute.pumpswap.json'));
    }) as unknown as typeof fetch;
    let now = 1_000_000;
    const gt = new GeckoTerminalClient({ fetchFn, now: () => now, ttlMs: 60_000 });
    const candles = await gt.ohlcv(POOL, '1');
    expect(candles!.length).toBe(5);
    expect(candles![0]!.t).toBeLessThan(candles![4]!.t); // ascending
    expect(candles![0]!.c).toBeGreaterThan(0.0001); // SOL-denominated (~0.0002), not USD
    await gt.ohlcv(POOL, '1');
    expect(calls).toBe(1); // cached
    now += 61_000;
    mode = 'limited';
    expect(await gt.ohlcv(POOL, '1')).toHaveLength(5); // stale cache instead of failing
    expect(await gt.ohlcv(POOL, '5')).toBeNull();
    const before = calls;
    await gt.ohlcv(POOL, '15');
    expect(calls).toBe(before); // blocked for a minute after a rate limit
  });
});

describe('Notifier', () => {
  const setup = (fetchFn?: typeof fetch) => {
    const lines: string[] = [];
    const db = new Db(':memory:');
    const secrets = new SecretsHolder();
    const notifier = new Notifier({
      settings: new SettingsRepo(db),
      secrets,
      logger: createLogger({ sinks: [{ write: (l) => lines.push(l) }] }),
      ...(fetchFn ? { fetchFn } : {}),
    });
    return { notifier, secrets, lines };
  };

  it('validates settings and the Telegram chat id', () => {
    const { notifier } = setup();
    const s = notifier.settings;
    expect(s.toast.buy).toBe(true);
    expect(() => notifier.setSettings({ ...s, telegram: { ...s.telegram, chatId: 'drop table' } })).toThrow('Chat-ID');
    expect(() => notifier.setSettings({ nope: 1 })).toThrow();
    const saved = notifier.setSettings({ ...s, toast: { ...s.toast, sell: false }, telegram: { ...s.telegram, enabled: true, chatId: ' -100123 ' } });
    expect(saved.telegram.chatId).toBe('-100123');
    expect(notifier.settings.toast.sell).toBe(false);
  });

  it('routes notifications to toasts according to settings', () => {
    const { notifier } = setup();
    const toast = vi.fn();
    notifier.setHostToast(toast);
    notifier.setSettings({ ...notifier.settings, toast: { buy: true, sell: false, halt: true, error: true } });
    notifier.notify({ kind: 'buy', title: 'b', body: 'x' });
    notifier.notify({ kind: 'sell', title: 's', body: 'x' });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]![0]).toMatchObject({ kind: 'buy' });
  });

  it('sends Telegram messages without ever logging the bot token', async () => {
    const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
    const bodies: unknown[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain(`/bot${TOKEN}/sendMessage`);
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? Response.json({ ok: true }) : new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;
    const { notifier, secrets, lines } = setup(fetchFn);
    secrets.replaceAll({ telegramBotToken: TOKEN });
    notifier.setSettings({ ...notifier.settings, telegram: { ...notifier.settings.telegram, enabled: true, chatId: '42' } });
    expect(await notifier.test()).toEqual({ toast: false, telegram: 'gesendet' });
    expect(bodies[0]).toMatchObject({ chat_id: '42', disable_web_page_preview: true });
    const failed = await notifier.test();
    expect(failed.telegram).toContain('401');
    expect(lines.join('\n')).not.toContain('AAHdqTcv');
    expect(failed.telegram).not.toContain('AAHdqTcv');
  });
});

describe('EventLog', () => {
  it('stores and lists feed events newest first', () => {
    const log = new EventLog(new Db(':memory:'));
    log.add({ level: 'info', type: 'bot.start', message: 'Bot gestartet' });
    const e = log.add({ level: 'info', type: 'buy', message: 'Bought $X', mint: MINT, strategyId: 'basis' });
    expect(log.recent(10).map((x) => x.id)).toEqual([e.id, e.id - 1]);
    expect(log.recent(1)[0]).toMatchObject({ type: 'buy', mint: MINT, strategyId: 'basis' });
  });
});

describe('TokenService', () => {
  it('builds chart data with markers and position levels, and token details', async () => {
    const db = new Db(':memory:');
    const store = new PaperStore(db);
    const candles = new CandleStore(db);
    store.ensureWallet('basis', 10);
    store.markSeen(MINT, { symbol: 'CLAUDIA', name: 'Claudia', source: 'trending', launchpad: 'pump.fun', creator: null });
    store.setPairAddress(MINT, POOL);
    const now = Date.now();
    candles.record(MINT, now - 120_000, 0.0002);
    candles.record(MINT, now - 60_000, 0.00021);
    const { positionId } = store.openPosition({
      strategyId: 'basis', mint: MINT, symbol: 'CLAUDIA', decimals: 6, qty: 500, costSol: 0.1, priceSol: 0.0002, liquidityUsd: 600_000,
      exitCostPct: 1, entryReason: 'Signal', score: 70, features: {}, fill: { feeSol: 0.0007, source: 'jupiter-quote', solUsd: 150, usdPerEur: 1.09 },
    });
    const fetchFn = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes('geckoterminal')) return new Response(fixture('geckoterminal-ohlcv-minute.pumpswap.json'));
      if (u.includes('dexscreener')) return new Response(fixture('dexscreener-tokens.pumptoken.json'));
      if (u.includes('rugcheck')) return new Response(fixture('rugcheck-report.bonk.json'));
      return new Response('x', { status: 404 });
    }) as typeof fetch;
    const svc = new TokenService({
      store, candles, strategies: DEFAULT_STRATEGIES,
      gecko: new GeckoTerminalClient({ fetchFn }),
      dex: new DexScreenerClient({ fetchFn }),
      rug: new RugCheckClient({ fetchFn }),
    });
    const chart = await svc.chart(MINT, '1');
    expect(chart.pairAddress).toBe(POOL);
    expect(chart.sources).toEqual(['GeckoTerminal', 'eigene Snapshots']);
    expect(chart.candles.length).toBeGreaterThanOrEqual(5);
    expect(chart.markers).toHaveLength(1);
    expect(chart.markers[0]).toMatchObject({ side: 'buy', label: 'Kauf' });
    expect(chart.levels).toMatchObject({ entryPriceSol: 0.1 / 500, strategyId: 'basis' });
    expect(chart.levels!.stopPriceSol).toBeLessThan(chart.levels!.entryPriceSol);

    const detail = await svc.detail(MINT);
    expect(detail).toMatchObject({ symbol: 'CLAUDIA', dexId: 'pumpswap' });
    expect(detail.positions[0]!.id).toBe(positionId);
    expect(detail.trades).toHaveLength(1);
    expect(detail.holders!.length).toBeGreaterThan(0);
    expect(detail.holders!.every((h) => h.address !== 'ES7yhSrYeFo4U1PfJHNRkbfCWxCwPLk2DjrEbmN8bg58')).toBe(true); // pool excluded

    await expect(svc.chart('not-a-mint', '1')).rejects.toThrow('Ungültige');
    void WSOL;
  });
});
