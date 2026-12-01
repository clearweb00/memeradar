/**
 * Keeps the read-only main wallet overview fresh (periodic + manual refresh)
 * and notifies listeners (API stream) on every update.
 */
import { validateMainWalletInput, type HistoryRange, type WalletHistory, type WalletOverview } from '@memeradar/shared';
import type { Logger } from '../infra/logger.js';
import type { SettingsRepo, WalletSnapshotRepo, WalletValueHistoryRepo } from '../store/repos.js';
import type { WalletReader } from './walletReader.js';

export const SETTING_MAIN_WALLET = 'mainWalletAddress';
const SNAPSHOT_EVERY_MS = 60 * 60_000;
const RANGE_MS: Record<Exclude<HistoryRange, 'all'>, number> = {
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
};

export class MainWalletService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: WalletOverview | undefined;
  private inflight: Promise<WalletOverview> | null = null;
  private lastRefreshAt = 0;
  private lastSnapshotAt = 0;
  private listeners = new Set<(o: WalletOverview) => void>();

  constructor(
    private readonly deps: {
      reader: WalletReader;
      settings: SettingsRepo;
      snapshots: WalletSnapshotRepo;
      history: WalletValueHistoryRepo;
      logger: Logger;
      refreshIntervalMs: number;
      minManualRefreshMs: number;
      now?: () => number;
    },
  ) {
    const addr = this.address;
    if (addr) this.current = deps.snapshots.latest(addr);
  }

  get address(): string | null {
    return this.deps.settings.get<string>(SETTING_MAIN_WALLET) ?? null;
  }

  get overview(): WalletOverview | undefined {
    return this.current;
  }

  onUpdate(l: (o: WalletOverview) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Validates and stores a new address. Throws a coded error for secrets/invalid input. */
  setAddress(input: string): string {
    const v = validateMainWalletInput(input);
    if (!v.ok) {
      const err = new Error(v.code) as Error & { code: string };
      err.code = v.code;
      throw err;
    }
    this.deps.settings.set(SETTING_MAIN_WALLET, v.address);
    this.current = this.deps.snapshots.latest(v.address);
    this.deps.logger.info('main wallet set', { wallet: v.address });
    void this.refresh(false).catch(() => {});
    return v.address;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(false).catch(() => {}), this.deps.refreshIntervalMs);
    void this.refresh(false).catch(() => {});
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Recorded value series of the main wallet (bucketed for the chart). */
  history(range: HistoryRange): WalletHistory {
    const addr = this.address;
    if (!addr) throw Object.assign(new Error('NO_MAIN_WALLET'), { code: 'NO_MAIN_WALLET' });
    const to = (this.deps.now ?? Date.now)();
    const from = range === 'all' ? (this.deps.history.firstTs(addr) ?? to) : to - RANGE_MS[range];
    const points = this.deps.history.series(addr, from, to).map((p) => ({
      t: Math.floor(p.ts / 1000),
      usd: p.usd,
      eur: p.eur,
      sol: p.sol,
    }));
    return { address: addr, range, points };
  }

  /** Refreshes the overview. Manual refreshes are throttled; concurrent calls share one request. */
  async refresh(manual: boolean): Promise<WalletOverview> {
    const addr = this.address;
    if (!addr) throw Object.assign(new Error('NO_MAIN_WALLET'), { code: 'NO_MAIN_WALLET' });
    if (this.inflight) return this.inflight;
    const now = (this.deps.now ?? Date.now)();
    if (manual && this.current?.address === addr && now - this.lastRefreshAt < this.deps.minManualRefreshMs) {
      return this.current;
    }
    this.inflight = (async () => {
      try {
        const o = await this.deps.reader.overview(addr);
        this.current = o;
        this.lastRefreshAt = now;
        if (o.totals.usd !== null) {
          this.deps.history.record(addr, { ts: now, usd: o.totals.usd, eur: o.totals.eur, sol: o.sol.ui });
        }
        if (now - this.lastSnapshotAt >= SNAPSHOT_EVERY_MS) {
          this.deps.snapshots.insert('main', o);
          this.lastSnapshotAt = now;
        }
        for (const l of this.listeners) l(o);
        return o;
      } catch (err) {
        this.deps.logger.warn('main wallet refresh failed', { err });
        throw err;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
