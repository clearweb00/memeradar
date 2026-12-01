/**
 * Keeps the read-only main wallet overview fresh (periodic + manual refresh)
 * and notifies listeners (API stream) on every update.
 */
import { validateMainWalletInput, type WalletOverview } from '@memeradar/shared';
import type { Logger } from '../infra/logger.js';
import type { SettingsRepo, WalletSnapshotRepo } from '../store/repos.js';
import type { WalletReader } from './walletReader.js';

export const SETTING_MAIN_WALLET = 'mainWalletAddress';
const SNAPSHOT_EVERY_MS = 15 * 60_000;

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
