/**
 * Bot engine (PAPER in M2).
 *
 * Pipeline per discovered token (PLAN.md §5.1, cheap before expensive):
 *   discovery -> observation window -> cheap filters (free data)
 *   -> score >= threshold -> RugCheck (deep filters) -> Jupiter buy+sell quote
 *   (exit/honeypot test, impact) -> cost check -> RiskGuard -> paper fill.
 * Open positions are monitored independently of the bot state: exits run even
 * when the bot is paused or stopped.
 */
import type { BotMode, BotState, BotStatus, Candidate, FilterResult, Position, ScorePart, StreamEvent, StrategySummary } from '@memeradar/shared';
import type { Logger } from '../infra/logger.js';
import { Priority } from '../infra/rateLimiter.js';
import { WSOL, type DexPair, type DexScreenerClient } from '../market/dexscreener.js';
import { NoRouteError, type JupiterDataClient, type TokenInfo } from '../market/jupiter.js';
import type { RugCheckClient, RugReport } from '../market/rugcheck.js';
import type { PumpPortalFeed } from '../feeds/pumpportal.js';
import type { CandleStore } from '../market/candles.js';
import type { EventLog, Notifier, NotifyKind } from '../notify/notifier.js';
import type { GateResult } from '../live/gate.js';
import { LiveExecutionError, type LiveExecutor } from '../live/liveExecutor.js';
import { PROGRAMS } from '../live/txInspector.js';
import type { KeyVault } from '../wallet/vault.js';
import { estimateCosts, tpCoversCosts } from './costModel.js';
import { evaluateExit } from './exits.js';
import { buildFeatures, type Features, type QuoteCheck } from './features.js';
import { firstFailure, runFilters } from './filters.js';
import { NoPriceError, SimulatedFailure, type PaperExecutor } from './paperExecutor.js';
import { compactFeatures, type PaperStore, type PositionRow } from './paperStore.js';
import type { RiskGuard } from './risk.js';
import { scoreFeatures } from './score.js';
import { positionSizeSol, type StrategyConfig } from './strategy.js';

type Source = 'migration' | 'new' | 'trending';

interface Observation {
  mint: string;
  source: Source;
  firstSeenAt: number;
  /** Start of the observation window (graduation time if known). */
  refAt: number;
  firstSeenPrice: number | null;
  candidates: Map<string, number>; // strategyId -> candidate row id
  open: Set<string>; // strategies still deciding
  token?: TokenInfo;
  pair?: DexPair;
  dataAt?: number;
  rug?: RugReport;
  rugTried?: boolean;
  quote?: QuoteCheck & { at: number; sizeSol: number };
  quoteFailedAt?: number;
  lastStage: Map<string, string>;
}

export interface EngineTimings {
  discoveryMs: number;
  observeMs: number;
  monitorMs: number;
}

export interface EngineDeps {
  store: PaperStore;
  risk: RiskGuard;
  executor: PaperExecutor;
  jupiter: JupiterDataClient;
  dex: DexScreenerClient;
  rug: RugCheckClient;
  feed: PumpPortalFeed | null;
  strategies: StrategyConfig[];
  logger: Logger;
  emit: (ev: StreamEvent) => void;
  usdPerEur: () => number | null;
  now?: () => number;
  timings?: Partial<EngineTimings>;
  maxObserving?: number;
  candles?: CandleStore;
  events?: EventLog;
  notifier?: Notifier;
  live?: { executor: LiveExecutor; vault: KeyVault; gate: (s: StrategyConfig) => GateResult };
}

export class ModeError extends Error {
  readonly code = 'BAD_REQUEST';
}

const QUOTE_TTL_MS = 20_000;
const SOL_PRICE_TTL_MS = 5 * 60_000;

export class BotEngine {
  private state: BotState = 'stopped';
  /** Always PAPER after a restart; LIVE must be switched on explicitly every session. */
  private mode: BotMode = 'PAPER';
  private liveSol: { value: number | null; at: number } = { value: null, at: 0 };
  private lockWarned = new Set<number>();
  private startedAt: number | null = null;
  private obs = new Map<string, Observation>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private busy = { observe: false, monitor: false };
  private discoveryInflight: Promise<void> | null = null;
  private solUsd: { value: number | null; at: number } = { value: null, at: 0 };
  private sources: Record<string, { ok: boolean; detail: string }> = {};
  private readonly t: EngineTimings;
  private readonly now: () => number;
  private readonly byId: Map<string, StrategyConfig>;

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? Date.now;
    this.t = { discoveryMs: 60_000, observeMs: 15_000, monitorMs: 10_000, ...d.timings };
    this.byId = new Map(d.strategies.map((s) => [s.id, s]));
  }

  // ------------------------------------------------------------------ lifecycle
  init(): void {
    for (const s of this.d.strategies) this.d.store.ensureWallet(s.id, s.sizing.budgetSol);
    if (this.d.live) {
      void this.d.live.executor.reconcile().catch((err: unknown) => this.d.logger.warn('live reconcile failed', { err }));
    }
    const expired = this.d.store.expireStaleObserving();
    if (expired > 0) this.d.logger.info('expired stale candidates after restart', { expired });
    // Exits always run, independent of the bot state.
    this.monitorTimer = setInterval(() => void this.monitorTick(), this.t.monitorMs);
    void this.monitorTick();
  }

  shutdown(): void {
    this.stopTimers();
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = null;
    this.d.feed?.stop();
  }

  command(cmd: 'start' | 'pause' | 'stop'): BotStatus {
    if (cmd === 'start' && this.state !== 'running') {
      const wasStopped = this.state === 'stopped';
      // Set the state first: the ticks below check it.
      this.state = 'running';
      if (wasStopped) {
        this.startedAt = this.now();
        this.d.feed?.start();
        this.timers.push(setInterval(() => void this.discoveryTick(), this.t.discoveryMs));
        this.timers.push(setInterval(() => void this.observeTick(), this.t.observeMs));
        void this.discoveryTick();
      }
    } else if (cmd === 'pause' && this.state === 'running') {
      this.state = 'paused'; // keeps observing (data collection), no new entries
    } else if (cmd === 'stop' && this.state !== 'stopped') {
      this.state = 'stopped';
      this.stopTimers();
      this.d.feed?.stop();
      for (const o of this.obs.values()) this.closeObservation(o, 'expired', 'Bot gestoppt');
      this.obs.clear();
      this.startedAt = null;
    }
    this.d.logger.info('bot command', { cmd, state: this.state });
    const label = { start: 'Bot gestartet (PAPER)', pause: 'Bot pausiert – beobachtet weiter, kauft nicht', stop: 'Bot gestoppt' }[cmd];
    this.logEvent({ level: 'info', type: `bot.${cmd}`, message: label });
    const st = this.status();
    this.d.emit({ type: 'bot.status', data: st });
    return st;
  }

  get botMode(): BotMode {
    return this.mode;
  }

  /** Switches PAPER/LIVE. LIVE needs an unlocked vault and at least one strategy that passed the gate. */
  setMode(mode: BotMode): BotStatus {
    if (mode === 'LIVE') {
      if (!this.d.live) throw new ModeError('LIVE ist in dieser Umgebung nicht verfügbar.');
      if (!this.d.live.vault.isUnlocked) throw new ModeError('Bot-Wallet ist gesperrt – bitte zuerst entsperren.');
      const passed = this.d.strategies.filter((s) => s.enabled && this.d.live!.gate(s).passed);
      if (passed.length === 0) throw new ModeError('Noch keine Strategie hat das LIVE-Gate bestanden (≥ 100 Paper-Trades mit positiver Expectancy).');
      this.mode = 'LIVE';
      this.logEvent(
        { level: 'warn', type: 'mode.live', message: `🔥 LIVE-Modus aktiv für: ${passed.map((s) => s.name).join(', ')} (Mini-Limits)` },
        { kind: 'halt', title: '🔥 LIVE-Modus aktiv', body: `Echter Handel für ${passed.map((s) => s.name).join(', ')}. Mini-Limits aktiv.` },
      );
    } else {
      this.mode = 'PAPER';
      this.logEvent({ level: 'info', type: 'mode.paper', message: '📄 PAPER-Modus aktiv' });
    }
    const st = this.status();
    this.d.emit({ type: 'bot.status', data: st });
    return st;
  }

  /** Not-Aus: stop everything, revoke all approvals, optionally sell every open position. */
  async emergencyStop(sellAll: boolean): Promise<BotStatus> {
    if (this.state !== 'stopped') this.command('stop');
    this.mode = 'PAPER';
    this.d.risk.revokeAll();
    this.logEvent(
      { level: 'error', type: 'emergency', message: `🛑 NOT-AUS ausgelöst${sellAll ? ' – alle Positionen werden verkauft' : ''}` },
      { kind: 'error', title: '🛑 Not-Aus ausgelöst', body: sellAll ? 'Bot gestoppt, alle Positionen werden verkauft.' : 'Bot gestoppt, Freigaben widerrufen.' },
    );
    if (sellAll) {
      const open = this.d.store.openPositions();
      const pairs = open.length > 0 ? await this.d.dex.pairs([...new Set(open.map((p) => p.mint))], Priority.Exit) : new Map();
      for (const p of open) {
        const cfg = this.byId.get(p.strategy_id);
        if (cfg) await this.sellPosition(p, cfg, pairs.get(p.mint), 1, 'Not-Aus: alles verkaufen', false);
      }
    }
    const st = this.status();
    this.d.emit({ type: 'bot.status', data: st });
    return st;
  }

  private async liveBalance(): Promise<number> {
    if (!this.d.live) return 0;
    if (this.now() - this.liveSol.at > 15_000 || this.liveSol.value === null) {
      try {
        this.liveSol = { value: await this.d.live.executor.solBalance(), at: this.now() };
      } catch {
        /* keep last */
      }
    }
    return this.liveSol.value ?? 0;
  }

  private stopTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  get botState(): BotState {
    return this.state;
  }

  // ------------------------------------------------------------------ discovery
  /** Called by PumpPortal events and the Jupiter discovery poll. */
  discover(token: { mint: string; source: Source; symbol?: string | null; name?: string | null; launchpad?: string | null; creator?: string | null; graduatedAt?: string | null; createdAt?: string | null }): void {
    if (this.state === 'stopped' || this.obs.has(token.mint) || token.mint === WSOL) return;
    const now = this.now();
    const refIso = token.source === 'migration' ? (token.graduatedAt ?? null) : token.source === 'new' ? (token.createdAt ?? null) : null;
    const refAt = refIso ? Date.parse(refIso) : now;
    const strategies = this.d.strategies.filter((s) => {
      if (!s.enabled) return false;
      if (s.universe === 'migrated' && token.source !== 'migration') return false;
      if (s.universe === 'curve' && token.source !== 'new') return false;
      if (s.universe === 'trending' && token.source === 'new') return false;
      const ageRef = token.graduatedAt ?? token.createdAt;
      if (ageRef && (now - Date.parse(ageRef)) / 60_000 > s.maxAgeMin) return false;
      return true;
    });
    if (strategies.length === 0) return;
    if (this.obs.size >= (this.d.maxObserving ?? 40)) return; // bounded load; newer tokens come again

    this.d.store.markSeen(token.mint, {
      symbol: token.symbol ?? null,
      name: token.name ?? null,
      source: token.source,
      launchpad: token.launchpad ?? null,
      creator: token.creator ?? null,
    });
    const o: Observation = {
      mint: token.mint,
      source: token.source,
      firstSeenAt: now,
      refAt: Number.isFinite(refAt) ? refAt : now,
      firstSeenPrice: null,
      candidates: new Map(),
      open: new Set(),
      lastStage: new Map(),
    };
    for (const s of strategies) {
      const id = this.d.store.createCandidate({ mint: token.mint, strategyId: s.id, symbol: token.symbol ?? null, name: token.name ?? null, source: token.source });
      if (id === null) continue; // already evaluated earlier for this strategy
      o.candidates.set(s.id, id);
      o.open.add(s.id);
      this.emitCandidate(id);
    }
    if (o.open.size > 0) this.obs.set(token.mint, o);
  }

  /** One discovery round. Concurrent callers share the in-flight round. */
  discoveryTick(): Promise<void> {
    if (this.state === 'stopped') return Promise.resolve();
    if (this.discoveryInflight) return this.discoveryInflight;
    this.discoveryInflight = this.runDiscovery().finally(() => {
      this.discoveryInflight = null;
    });
    return this.discoveryInflight;
  }

  private async runDiscovery(): Promise<void> {
    {
      const wantCurve = this.d.strategies.some((s) => s.enabled && s.universe === 'curve');
      const wantMigrated = this.d.strategies.some((s) => s.enabled && s.universe === 'migrated');
      const trending = await this.d.jupiter.category('toptrending', '5m', 50).catch((err: unknown) => {
        this.sources.jupiter = { ok: false, detail: `Discovery-Fehler: ${(err as Error).message}` };
        return [] as TokenInfo[];
      });
      if (trending.length > 0) this.sources.jupiter = { ok: true, detail: `${trending.length} Trending-Tokens` };
      for (const t of trending) {
        // Fresh pump.fun graduations also feed the "migrated" universe (fallback when the PumpPortal stream is down).
        if (wantMigrated && t.launchpad === 'pump.fun' && t.graduatedAt) {
          this.discover({ mint: t.id, source: 'migration', symbol: t.symbol ?? null, name: t.name ?? null, launchpad: t.launchpad, creator: t.dev ?? null, graduatedAt: t.graduatedAt, createdAt: t.createdAt ?? null });
        }
        this.discover({ mint: t.id, source: 'trending', symbol: t.symbol ?? null, name: t.name ?? null, launchpad: t.launchpad ?? null, creator: t.dev ?? null, graduatedAt: t.graduatedAt ?? null, createdAt: t.createdAt ?? null });
      }
      if (wantCurve) {
        const recent = await this.d.jupiter.recent().catch(() => [] as TokenInfo[]);
        for (const t of recent) {
          if (t.launchpad === 'pump.fun' && !t.graduatedAt) {
            this.discover({ mint: t.id, source: 'new', symbol: t.symbol ?? null, name: t.name ?? null, launchpad: t.launchpad, creator: t.dev ?? null, createdAt: t.createdAt ?? null });
          }
        }
      }
      await this.refreshSolPrice();
      this.d.emit({ type: 'bot.status', data: this.status() });
    }
  }

  private async refreshSolPrice(): Promise<void> {
    if (this.now() - this.solUsd.at < SOL_PRICE_TTL_MS) return;
    try {
      const p = await this.d.jupiter.prices([WSOL], Priority.Background);
      this.solUsd = { value: p.get(WSOL)?.usdPrice ?? this.solUsd.value, at: this.now() };
    } catch {
      /* keep last */
    }
  }

  // ------------------------------------------------------------------ observation
  async observeTick(): Promise<void> {
    if (this.busy.observe || this.state === 'stopped' || this.obs.size === 0) return;
    this.busy.observe = true;
    try {
      const list = [...this.obs.values()];
      const mints = list.map((o) => o.mint);
      const [tokens, pairs] = await Promise.all([
        this.d.jupiter.tokens(mints, Priority.Background).catch(() => [] as TokenInfo[]),
        this.d.dex.pairs(mints, Priority.Background),
      ]);
      const now = this.now();
      this.sources.dexscreener = { ok: pairs.size > 0 || mints.length === 0, detail: `${pairs.size}/${mints.length} Paare` };
      const tokenBy = new Map(tokens.map((t) => [t.id, t]));
      for (const o of list) {
        const t = tokenBy.get(o.mint);
        if (t) o.token = t;
        const p = pairs.get(o.mint);
        if (p) {
          o.pair = p;
          o.dataAt = now;
          this.trackPair(o.mint, p, now);
          if (o.firstSeenPrice === null && p.priceNative) o.firstSeenPrice = Number(p.priceNative);
        }
        for (const sid of [...o.open]) {
          try {
            await this.evaluate(o, this.byId.get(sid)!);
          } catch (err) {
            this.d.logger.warn('candidate evaluation failed', { mint: o.mint, strategy: sid, err });
          }
        }
        if (o.open.size === 0) this.obs.delete(o.mint);
      }
      this.d.emit({ type: 'bot.status', data: this.status() });
    } finally {
      this.busy.observe = false;
    }
  }

  private async evaluate(o: Observation, s: StrategyConfig): Promise<void> {
    const now = this.now();
    const candidateId = o.candidates.get(s.id)!;
    // Minimum observation counts from graduation/creation; the window closes maxSec after discovery.
    const sinceRefSec = (now - o.refAt) / 1000;
    const sinceSeenSec = (now - o.firstSeenAt) / 1000;
    const base = (extra: Partial<Parameters<typeof buildFeatures>[0]> = {}) =>
      buildFeatures({
        mint: o.mint,
        now,
        token: o.token,
        pair: o.pair,
        rug: o.rug,
        firstSeenPriceSol: o.firstSeenPrice,
        quote: o.quote && now - o.quote.at < QUOTE_TTL_MS ? o.quote : undefined,
        quoteFailed: o.quoteFailedAt !== undefined && now - o.quoteFailedAt < QUOTE_TTL_MS,
        ...extra,
      });

    let f = base();
    const cheap = runFilters(f, s, ['cheap']);
    const cheapFail = firstFailure(cheap);
    // Only judge cheap filters once data arrived (otherwise everything is "unknown").
    if (cheapFail && o.token && o.pair) return this.decide(o, s, 'rejected', 'cheap', cheapFail.label + ': ' + cheapFail.detail, f, cheap);

    if (sinceSeenSec > s.observe.maxSec) {
      return this.decide(o, s, 'expired', 'window', 'Beobachtungsfenster abgelaufen ohne Kaufsignal', f, cheap);
    }

    let score = scoreFeatures(f, s);
    this.updateObserving(candidateId, o, s, 'cheap', score.total, score.parts, cheap, f);
    if (sinceRefSec < s.observe.minSec || !o.token || !o.pair) return;
    if (score.total < s.score.threshold) return; // keep watching; may improve

    // ---- deep: RugCheck (once per token)
    if (!o.rugTried) {
      o.rugTried = true;
      try {
        o.rug = await this.d.rug.report(o.mint, Priority.Quote);
        this.sources.rugcheck = { ok: true, detail: 'ok' };
      } catch (err) {
        this.sources.rugcheck = { ok: false, detail: (err as Error).message };
      }
      f = base();
    }
    const deep = runFilters(f, s, ['cheap', 'deep']);
    const deepFail = firstFailure(deep);
    if (deepFail) return this.decide(o, s, 'rejected', 'deep', deepFail.label + ': ' + deepFail.detail, f, deep);

    // ---- quote: buy + sell (exit test) for the planned size
    const wallet = this.d.store.walletView(s.id, o.mint);
    const sizeSol = Math.min(positionSizeSol(s, wallet.equitySol), this.d.risk.config.maxSolPerTrade);
    if (!o.quote || now - o.quote.at >= QUOTE_TTL_MS || o.quote.sizeSol < sizeSol * 0.5) {
      await this.fetchQuote(o, sizeSol, s.costs.maxSlippageBps);
    }
    f = base();
    const all = runFilters(f, s, ['cheap', 'deep', 'quote']);
    const quoteFail = firstFailure(all);
    if (quoteFail) return this.decide(o, s, 'rejected', 'quote', quoteFail.label + ': ' + quoteFail.detail, f, all);
    score = scoreFeatures(f, s);
    if (score.total < s.score.threshold) {
      this.updateObserving(candidateId, o, s, 'quote', score.total, score.parts, all, f);
      return;
    }

    const costs = estimateCosts(sizeSol, f.roundTripLossPct ?? 100, s.costs.txCostSol);
    if (!tpCoversCosts(s.exits.tp1Multiple, costs, s.costs.minTpCostMultiple)) {
      return this.decide(o, s, 'rejected', 'costs', `Kosten ${costs.totalPct.toFixed(1)} % zu hoch für TP ${s.exits.tp1Multiple}x`, f, all, score.total, score.parts);
    }

    // ---- risk + execution
    if (this.state !== 'running') {
      this.updateObserving(candidateId, o, s, 'paused', score.total, score.parts, all, f);
      return;
    }
    const reason = `Signal: Score ${score.total.toFixed(0)} ≥ ${s.score.threshold}`;
    const live = Boolean(this.mode === 'LIVE' && this.d.live && this.d.live.vault.isUnlocked && this.d.live.gate(s).passed);
    const riskWallet = live
      ? this.d.store.liveWalletView(s.id, o.mint, await this.liveBalance(), this.d.risk.config.liveMaxExposureSol)
      : wallet;
    const orderSize = live ? Math.min(sizeSol, this.d.risk.config.liveMaxSolPerTrade) : sizeSol;
    const decision = this.d.risk.check(
      {
        side: 'buy',
        strategyId: s.id,
        mint: o.mint,
        symbol: f.symbol,
        sizeSol: orderSize,
        slippageBps: s.costs.maxSlippageBps,
        priceImpactPct: f.buyImpactPct,
        dataAgeSec: o.dataAt ? (now - o.dataAt) / 1000 : Infinity,
        reason,
        live,
      },
      riskWallet,
      { maxOpenPositions: s.sizing.maxOpenPositions, maxExposurePct: s.sizing.maxExposurePct },
      this.state === 'running',
    );
    if (!decision.ok) {
      if (decision.halt && !riskWallet.halted) {
        this.d.store.halt(s.id, decision.reason);
        this.logEvent(
          { level: 'warn', type: 'halt', message: `⛔ Strategie ${s.name} gestoppt: ${decision.reason}`, strategyId: s.id },
          { kind: 'halt', title: `⛔ ${s.name} gestoppt (Paper)`, body: `${decision.reason}. Neue Käufe ruhen bis morgen.` },
        );
      }
      return this.decide(o, s, 'rejected', 'risk', `RiskGuard: ${decision.reason}`, f, all, score.total, score.parts);
    }
    const exitCostPct = (f.sellImpactPct ?? 0) + (o.quote?.feeBps ?? 0) / 100 + (s.costs.txCostSol / sizeSol) * 100;
    try {
      const tokenProgram = o.token.tokenProgram ?? PROGRAMS.token;
      const fill = live
        ? await this.d.live!.executor.buy(decision.order, { decimals: o.token.decimals, tokenProgram, purpose: 'strategy' })
        : await this.d.executor.buy(decision.order, { decimals: o.token.decimals, pair: o.pair, txCostSol: s.costs.txCostSol });
      if (!(fill.qty > 0)) throw new NoPriceError();
      const { positionId, fillId } = this.d.store.openPosition({
        strategyId: s.id,
        mint: o.mint,
        symbol: f.symbol,
        decimals: o.token.decimals,
        qty: fill.qty,
        costSol: fill.solAmount,
        priceSol: f.priceSol ?? fill.solAmount / fill.qty,
        liquidityUsd: f.liquidityUsd,
        exitCostPct,
        entryReason: reason,
        score: score.total,
        features: compactFeatures(f),
        fill: { feeSol: fill.feeSol, source: live ? 'jupiter-live' : fill.source, solUsd: this.solUsd.value, usdPerEur: this.d.usdPerEur() },
        mode: live ? 'LIVE' : 'PAPER',
        tokenProgram,
      });
      this.d.store.recordFailure(s.id, false);
      if (live) this.liveSol.at = 0; // refresh balance
      const sym = f.symbol ?? o.mint.slice(0, 4);
      this.logEvent(
        { level: 'info', type: 'buy', message: `🟢 Bought $${sym} – ${fill.solAmount.toFixed(4)} SOL (${s.name}${live ? ', LIVE' : ''}) · ${reason}`, mint: o.mint, strategyId: s.id },
        { kind: 'buy', title: `🟢 Gekauft: $${sym} (${live ? '🔥 LIVE' : 'Paper'})`, body: `${fill.solAmount.toFixed(4)} SOL · ${s.name}\n${reason}\nhttps://dexscreener.com/solana/${o.mint}`, mint: o.mint },
      );
      this.decide(o, s, 'bought', 'bought', `Gekauft: ${sizeSol.toFixed(3)} SOL (${fill.source === 'jupiter-quote' ? 'Jupiter-Quote' : 'Pool-Modell'})`, f, all, score.total, score.parts);
      this.emitPosition(positionId);
      this.emitTrade(fillId);
    } catch (err) {
      this.d.store.recordFailure(s.id, err instanceof SimulatedFailure || (err instanceof LiveExecutionError && err.kind !== 'blocked'));
      this.checkFailureStreak(s);
      const msg = err instanceof Error ? err.message : String(err);
      this.decide(o, s, 'rejected', 'execution', `Ausführung fehlgeschlagen: ${msg}`, f, all, score.total, score.parts);
    }
  }

  private async fetchQuote(o: Observation, sizeSol: number, slippageBps: number): Promise<void> {
    const lamports = BigInt(Math.floor(sizeSol * 1e9));
    try {
      const buy = await this.d.jupiter.quote(WSOL, o.mint, lamports, slippageBps, Priority.Quote);
      const sell = await this.d.jupiter.quote(o.mint, WSOL, buy.outAmount, slippageBps, Priority.Quote);
      const back = Number(sell.outAmount);
      o.quote = {
        buyImpactPct: buy.priceImpactPct,
        sellImpactPct: sell.priceImpactPct,
        roundTripLossPct: (1 - back / Number(lamports)) * 100,
        feeBps: Math.max(buy.feeBps, sell.feeBps),
        at: this.now(),
        sizeSol,
      };
      o.quoteFailedAt = undefined;
      this.sources.jupiterQuotes = { ok: true, detail: 'ok' };
    } catch (err) {
      if (err instanceof NoRouteError) o.quoteFailedAt = this.now();
      this.sources.jupiterQuotes = { ok: err instanceof NoRouteError, detail: (err as Error).message };
    }
  }

  private updateObserving(id: number, o: Observation, s: StrategyConfig, stage: string, score: number, parts: ScorePart[], filters: FilterResult[], f: Features): void {
    const key = `${stage}:${Math.round(score)}`;
    this.d.store.updateCandidate(id, {
      status: 'observing',
      stage,
      reason: stage === 'paused' ? 'Signal, aber Bot pausiert' : null,
      score,
      scoreParts: parts,
      filters,
      features: compactFeatures(f),
    });
    if (o.lastStage.get(s.id) !== key) {
      o.lastStage.set(s.id, key);
      this.emitCandidate(id);
    }
  }

  private decide(o: Observation, s: StrategyConfig, status: Candidate['status'], stage: string, reason: string, f: Features, filters: FilterResult[], score?: number, parts?: ScorePart[]): void {
    const id = o.candidates.get(s.id)!;
    const sc = score === undefined ? scoreFeatures(f, s) : { total: score, parts: parts ?? [] };
    this.d.store.updateCandidate(id, { status, stage, reason, score: sc.total, scoreParts: sc.parts, filters, features: compactFeatures(f) });
    o.open.delete(s.id);
    this.emitCandidate(id);
  }

  private closeObservation(o: Observation, status: Candidate['status'], reason: string): void {
    for (const sid of o.open) {
      const id = o.candidates.get(sid)!;
      const c = this.d.store.candidate(id);
      this.d.store.updateCandidate(id, {
        status,
        stage: 'window',
        reason,
        score: c?.score ?? null,
        scoreParts: c?.scoreParts ?? [],
        filters: c?.filters ?? [],
        features: c?.features ?? {},
      });
    }
    o.open.clear();
  }

  // ------------------------------------------------------------------ monitoring & exits
  async monitorTick(): Promise<void> {
    if (this.busy.monitor) return;
    const open = this.d.store.openPositions();
    if (open.length === 0) return;
    this.busy.monitor = true;
    try {
      const pairs = await this.d.dex.pairs([...new Set(open.map((p) => p.mint))], Priority.Exit);
      const now = this.now();
      for (const p of open) {
        const pair = pairs.get(p.mint);
        const price = pair?.priceNative ? Number(pair.priceNative) : null;
        if (pair) this.trackPair(p.mint, pair, now);
        this.d.store.updateMark(p.id, price, pair?.liquidity?.usd ?? null);
        const fresh = this.d.store.position(p.id)!;
        const cfg = this.byId.get(p.strategy_id);
        if (cfg) await this.checkExit(fresh, cfg, pair, now);
        this.emitPosition(p.id);
      }
    } catch (err) {
      this.d.logger.warn('monitor tick failed', { err });
    } finally {
      this.busy.monitor = false;
    }
  }

  private async checkExit(p: PositionRow, cfg: StrategyConfig, pair: DexPair | undefined, now: number): Promise<void> {
    const decision = evaluateExit(
      {
        entryPriceSol: p.entry_price_sol,
        qtyOpen: p.qty_open,
        highPriceSol: p.high_price_sol,
        lastHighAt: Date.parse(p.last_high_at),
        openedAt: Date.parse(p.opened_at),
        tp1Done: p.tp1_done === 1,
        entryLiquidityUsd: p.entry_liquidity_usd,
      },
      { priceSol: p.last_price_sol, at: p.last_price_at ? Date.parse(p.last_price_at) : null, liquidityUsd: p.last_liquidity_usd },
      cfg.exits,
      p.exit_cost_pct,
      now,
    );
    if (!decision) return;
    await this.sellPosition(p, cfg, pair, decision.fraction, decision.reason, decision.kind === 'tp1');
  }

  /** Manual "Jetzt verkaufen" from the UI. */
  async manualSell(positionId: number): Promise<Position> {
    const p = this.d.store.position(positionId);
    if (!p || p.status !== 'open') throw Object.assign(new Error('Position nicht offen'), { code: 'NOT_FOUND' });
    const cfg = this.byId.get(p.strategy_id);
    if (!cfg) throw new Error('Unbekannte Strategie');
    const pairs = await this.d.dex.pairs([p.mint], Priority.Exit);
    await this.sellPosition(p, cfg, pairs.get(p.mint), 1, 'Manuell verkauft („Jetzt verkaufen“)', false);
    return this.d.store.toPosition(this.d.store.position(positionId)!, cfg);
  }

  private async sellPosition(p: PositionRow, cfg: StrategyConfig, pair: DexPair | undefined, fraction: number, reason: string, tp1: boolean): Promise<void> {
    const qty = fraction >= 1 ? p.qty_open : p.qty_open * fraction;
    const isLive = p.mode === 'LIVE';
    if (isLive && (!this.d.live || !this.d.live.vault.isUnlocked)) {
      if (!this.lockWarned.has(p.id)) {
        this.lockWarned.add(p.id);
        this.logEvent(
          { level: 'error', type: 'live.locked', message: `⚠️ LIVE-Position $${p.symbol ?? p.mint.slice(0, 4)} soll verkauft werden (${reason}), aber die Bot-Wallet ist gesperrt!`, mint: p.mint, strategyId: cfg.id },
          { kind: 'error', title: '⚠️ Bot-Wallet gesperrt', body: `Verkauf von $${p.symbol ?? '?'} nicht möglich: ${reason}. Bitte entsperren.`, mint: p.mint },
        );
      }
      return;
    }
    this.lockWarned.delete(p.id);
    const decision = this.d.risk.check(
      { side: 'sell', strategyId: cfg.id, mint: p.mint, symbol: p.symbol, positionId: p.id, qty, slippageBps: Math.min(cfg.costs.maxSlippageBps * 2, this.d.risk.config.maxSlippageBps), reason },
      isLive
        ? this.d.store.liveWalletView(cfg.id, p.mint, await this.liveBalance(), this.d.risk.config.liveMaxExposureSol)
        : this.d.store.walletView(cfg.id, p.mint),
      { maxOpenPositions: cfg.sizing.maxOpenPositions, maxExposurePct: cfg.sizing.maxExposurePct },
      this.state === 'running',
    );
    if (!decision.ok) {
      this.d.logger.warn('sell rejected by RiskGuard', { position: p.id, reason: decision.reason });
      return;
    }
    try {
      const fill = isLive
        ? await this.d.live!.executor.sell(decision.order, { decimals: p.decimals, tokenProgram: p.token_program ?? PROGRAMS.token, purpose: 'strategy', positionId: p.id })
        : await this.d.executor.sell(decision.order, { decimals: p.decimals, pair, txCostSol: cfg.costs.txCostSol });
      const r = this.d.store.sell(p.id, {
        qty: fill.qty,
        proceedsSol: fill.solAmount,
        feeSol: fill.feeSol,
        source: fill.source,
        reason,
        solUsd: this.solUsd.value,
        usdPerEur: this.d.usdPerEur(),
        tp1,
      });
      this.d.store.recordFailure(cfg.id, false);
      const sym = p.symbol ?? p.mint.slice(0, 4);
      const pnl = `${r.pnlPct >= 0 ? '+' : ''}${r.pnlPct.toFixed(1)} %`;
      this.logEvent(
        { level: 'info', type: 'sell', message: `🔴 Sold $${sym} – ${pnl} (${cfg.name}) · ${reason}`, mint: p.mint, strategyId: cfg.id },
        { kind: 'sell', title: `${r.pnlPct >= 0 ? '💰' : '🔻'} Verkauft: $${sym} ${pnl} (${isLive ? '🔥 LIVE' : 'Paper'})`, body: `${fill.solAmount.toFixed(4)} SOL · ${cfg.name}\n${reason}`, mint: p.mint },
      );
      this.emitTrade(r.fillId);
      this.emitPosition(p.id);
    } catch (err) {
      // Exits are retried on the next monitor tick.
      this.d.store.recordFailure(cfg.id, err instanceof SimulatedFailure || err instanceof LiveExecutionError);
      this.checkFailureStreak(cfg);
      this.d.logger.warn('paper sell failed, will retry', { position: p.id, err });
    }
  }

  // ------------------------------------------------------------------ events, candles, notifications
  private trackPair(mint: string, pair: DexPair, now: number): void {
    if (pair.priceNative) this.d.candles?.record(mint, now, Number(pair.priceNative));
    this.d.store.setPairAddress(mint, pair.pairAddress);
  }

  private logEvent(
    e: { level: 'info' | 'warn' | 'error'; type: string; message: string; mint?: string | null; strategyId?: string | null },
    notify?: { kind: NotifyKind; title: string; body: string; mint?: string | null },
  ): void {
    const ev = this.d.events?.add(e);
    if (ev) this.d.emit({ type: 'event', data: ev });
    if (notify) this.d.notifier?.notify(notify);
  }

  private checkFailureStreak(s: StrategyConfig): void {
    const failures = this.d.store.wallet(s.id).failures;
    if (failures === this.d.risk.config.maxConsecutiveFailures) {
      this.logEvent(
        { level: 'error', type: 'failures', message: `⚠️ ${s.name}: ${failures} fehlgeschlagene Transaktionen in Folge – Käufe pausiert`, strategyId: s.id },
        { kind: 'error', title: `⚠️ ${s.name}: Transaktionen schlagen fehl`, body: `${failures} Fehlschläge in Folge. Neue Käufe werden blockiert, bis ein Trade wieder gelingt.` },
      );
    }
  }

  // ------------------------------------------------------------------ views
  status(): BotStatus {
    const since = Date.now() - 24 * 3600_000;
    const feed = this.d.feed?.status();
    const sources = { ...this.sources };
    if (feed) sources.pumpportal = { ok: feed.connected, detail: feed.detail };
    return {
      state: this.state,
      mode: this.mode,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      sources,
      strategies: this.d.strategies.map((s) => this.summary(s)),
      observing: this.obs.size,
      counters: this.d.store.candidateCounts(since),
      solUsd: this.solUsd.value,
    };
  }

  summary(s: StrategyConfig): StrategySummary {
    const w = this.d.store.walletView(s.id, null);
    const st = this.d.store.stats(s.id);
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      enabled: s.enabled,
      universe: s.universe,
      startSol: w.startSol,
      cashSol: w.cashSol,
      equitySol: w.equitySol,
      openPositions: w.openPositions,
      closedTrades: st.closed,
      realizedSol: st.realizedSol,
      unrealizedSol: w.equitySol - w.cashSol - w.exposureSol,
      todaySol: w.todayPnlSol,
      winRate: st.winRate,
      expectancySol: st.expectancySol,
      profitFactor: st.profitFactor,
      halted: w.halted,
    };
  }

  positions(limit = 100): Position[] {
    return this.d.store.recentPositions(limit).map((r) => this.d.store.toPosition(r, this.byId.get(r.strategy_id)));
  }

  private emitCandidate(id: number): void {
    const c = this.d.store.candidate(id);
    if (c) this.d.emit({ type: 'candidate', data: c });
  }

  private emitPosition(id: number): void {
    const r = this.d.store.position(id);
    if (r) this.d.emit({ type: 'position', data: this.d.store.toPosition(r, this.byId.get(r.strategy_id)) });
  }

  private emitTrade(fillId: number): void {
    const t = this.d.store.trade(fillId);
    if (t) this.d.emit({ type: 'trade', data: t });
  }
}
