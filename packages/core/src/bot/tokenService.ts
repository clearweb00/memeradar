/**
 * Token detail + chart data for the UI (read-only views).
 */
import type { ChartData, ChartTf, TokenDetail } from '@memeradar/shared';
import { Priority } from '../infra/rateLimiter.js';
import { aggregate, mergeCandles, type CandleStore, type GeckoTerminalClient } from '../market/candles.js';
import type { DexScreenerClient } from '../market/dexscreener.js';
import type { RugCheckClient } from '../market/rugcheck.js';
import type { PaperStore } from './paperStore.js';
import type { StrategyConfig } from './strategy.js';

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,48}$/;

export class TokenService {
  constructor(
    private readonly d: {
      store: PaperStore;
      candles: CandleStore;
      gecko: GeckoTerminalClient;
      dex: DexScreenerClient;
      rug: RugCheckClient;
      strategies: StrategyConfig[];
      now?: () => number;
    },
  ) {}

  private assertMint(mint: string): void {
    if (!MINT_RE.test(mint)) throw Object.assign(new Error('Ungültige Token-Adresse'), { code: 'BAD_REQUEST' });
  }

  private cfg(id: string): StrategyConfig | undefined {
    return this.d.strategies.find((s) => s.id === id);
  }

  async chart(mint: string, tf: ChartTf): Promise<ChartData> {
    this.assertMint(mint);
    const now = (this.d.now ?? Date.now)();
    const info = this.d.store.tokenInfo(mint);
    let pairAddress = info?.pairAddress ?? null;
    if (!pairAddress) {
      const pair = (await this.d.dex.pairs([mint], Priority.Background)).get(mint);
      pairAddress = pair?.pairAddress ?? null;
      if (pairAddress) this.d.store.setPairAddress(mint, pairAddress);
    }
    const tfMin = Number(tf);
    const own = aggregate(this.d.candles.oneMinute(mint, Math.floor(now / 1000) - 24 * 3600), tfMin);
    const history = pairAddress ? await this.d.gecko.ohlcv(pairAddress, tf) : null;
    const candles = mergeCandles(history ?? [], own);
    const sources = [...(history && history.length > 0 ? ['GeckoTerminal'] : []), ...(own.length > 0 ? ['eigene Snapshots'] : [])];

    const bucket = tfMin * 60;
    const markers = this.d.store
      .tradesForMint(mint)
      .map((t) => ({
        t: Math.floor(Date.parse(t.ts) / 1000 / bucket) * bucket,
        side: t.side,
        priceSol: t.priceSol,
        label: t.side === 'buy' ? 'Kauf' : `Verkauf ${t.pnlPct === null ? '' : `${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(0)} %`}`.trim(),
        strategyId: t.strategyId,
      }))
      .sort((a, b) => a.t - b.t);

    const open = this.d.store.positionsForMint(mint).find((p) => p.status === 'open');
    const pos = open ? this.d.store.toPosition(open, this.cfg(open.strategy_id)) : null;
    let note: string | null = null;
    if (!history) note = pairAddress ? 'Kurshistorie (GeckoTerminal) gerade nicht verfügbar – es werden nur eigene Kerzen gezeigt.' : 'Kein Pool gefunden.';
    else if (candles.length === 0) note = 'Noch keine Kursdaten.';

    return {
      mint,
      symbol: info?.symbol ?? null,
      pairAddress,
      tf,
      candles,
      sources,
      markers,
      levels: pos ? { entryPriceSol: pos.entryPriceSol, stopPriceSol: pos.stopPriceSol, tp1PriceSol: pos.tp1PriceSol, strategyId: pos.strategyId } : null,
      note,
    };
  }

  async detail(mint: string): Promise<TokenDetail> {
    this.assertMint(mint);
    const info = this.d.store.tokenInfo(mint);
    const pair = (await this.d.dex.pairs([mint], Priority.Background)).get(mint);
    if (pair?.pairAddress) this.d.store.setPairAddress(mint, pair.pairAddress);

    let holders: TokenDetail['holders'] = null;
    let holdersNote: string | null = null;
    try {
      const rug = await this.d.rug.report(mint, Priority.Background);
      const pools = new Set<string>();
      for (const m of rug.markets ?? []) for (const k of [m.pubkey, m.liquidityA, m.liquidityB]) if (k) pools.add(k);
      holders = (rug.topHolders ?? [])
        .filter((h) => !pools.has(h.address) && !pools.has(h.owner ?? ''))
        .slice(0, 10)
        .map((h) => ({ address: h.address, owner: h.owner ?? null, pct: h.pct ?? 0, insider: Boolean(h.insider) }));
    } catch {
      holdersNote = 'Holder-Daten (RugCheck) gerade nicht verfügbar.';
    }

    return {
      mint,
      symbol: info?.symbol ?? pair?.baseToken.symbol ?? null,
      name: info?.name ?? pair?.baseToken.name ?? null,
      pairAddress: pair?.pairAddress ?? info?.pairAddress ?? null,
      dexId: pair?.dexId ?? null,
      priceSol: pair?.priceNative ? Number(pair.priceNative) : null,
      priceUsd: pair?.priceUsd ? Number(pair.priceUsd) : null,
      liquidityUsd: pair?.liquidity?.usd ?? null,
      mcapUsd: pair?.marketCap ?? null,
      candidates: this.d.store.candidatesForMint(mint),
      positions: this.d.store.positionsForMint(mint).map((p) => this.d.store.toPosition(p, this.cfg(p.strategy_id))),
      trades: this.d.store.tradesForMint(mint),
      holders,
      holdersNote,
    };
  }
}
