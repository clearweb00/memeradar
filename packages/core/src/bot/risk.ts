/**
 * RiskGuard – the ONLY way to obtain an executable order.
 *
 * Strategy code produces plain `OrderIntent`s. Executors only accept
 * `ApprovedOrder`s, which can only be minted here (module-private token) and
 * are single-use with a short expiry. Executors must call `consume()` before
 * acting; a forged, reused or expired order is rejected.
 *
 * Buys are checked against all limits. Sells are never blocked by budget
 * limits (getting out must always be possible) – only sanity-checked.
 */
import { randomUUID } from 'node:crypto';

export interface RiskLimits {
  /** Absolute cap per trade (SOL). */
  maxSolPerTrade: number;
  /** SOL that must remain in the wallet for fees. */
  minReserveSol: number;
  /** Daily loss limit as percent of the wallet's start balance -> auto-halt. */
  dailyLossLimitPct: number;
  maxTradesPerHour: number;
  /** Minutes before the same token may be bought again by the same strategy. */
  reentryCooldownMin: number;
  maxConsecutiveFailures: number;
  maxDataAgeSec: number;
  maxPriceImpactPct: number;
  maxSlippageBps: number;
  /** Approved orders expire after this many ms. */
  approvalTtlMs: number;
  /** Mini-LIVE phase (PLAN §5.7): per-trade cap and total open LIVE exposure. */
  liveMaxSolPerTrade: number;
  liveMaxExposureSol: number;
  /** Manual, user-confirmed test swaps. */
  manualMaxSol: number;
}

export const DEFAULT_RISK_LIMITS: RiskLimits = {
  maxSolPerTrade: 1,
  minReserveSol: 0.05,
  dailyLossLimitPct: 10,
  maxTradesPerHour: 12,
  reentryCooldownMin: 24 * 60,
  maxConsecutiveFailures: 5,
  maxDataAgeSec: 60,
  maxPriceImpactPct: 5,
  maxSlippageBps: 1000,
  approvalTtlMs: 10_000,
  liveMaxSolPerTrade: 0.02,
  liveMaxExposureSol: 0.5,
  manualMaxSol: 0.02,
};

export interface StrategyLimits {
  maxOpenPositions: number;
  maxExposurePct: number;
}

/** Snapshot of a strategy wallet, provided by the position layer. */
export interface WalletView {
  startSol: number;
  cashSol: number;
  equitySol: number;
  openPositions: number;
  exposureSol: number;
  todayPnlSol: number;
  tradesLastHour: number;
  consecutiveFailures: number;
  /** ms timestamp of the last entry into this mint, or null. */
  lastEntryAt: number | null;
  holdsMint: boolean;
  openQty: number | null;
  halted: string | null;
}

export interface BuyIntent {
  side: 'buy';
  strategyId: string;
  mint: string;
  symbol: string | null;
  sizeSol: number;
  slippageBps: number;
  priceImpactPct: number | null;
  dataAgeSec: number;
  reason: string;
  /** Real money: Mini-LIVE limits apply. */
  live?: boolean;
}

export interface SellIntent {
  side: 'sell';
  strategyId: string;
  mint: string;
  symbol: string | null;
  positionId: number;
  qty: number;
  slippageBps: number;
  reason: string;
}

export type OrderIntent = BuyIntent | SellIntent;

const ISSUE = Symbol('risk-guard-issue');
const issued = new WeakSet<ApprovedOrder>();

export class ApprovedOrder {
  readonly id = randomUUID();
  private constructor(
    readonly intent: Readonly<OrderIntent>,
    readonly expiresAt: number,
    readonly epoch: number,
  ) {
    Object.freeze(this);
  }

  /** @internal Only RiskGuard holds the token. */
  static issue(token: symbol, intent: OrderIntent, expiresAt: number, epoch = 0): ApprovedOrder {
    if (token !== ISSUE) throw new Error('ApprovedOrder can only be issued by RiskGuard');
    const o = new ApprovedOrder(Object.freeze({ ...intent }), expiresAt, epoch);
    issued.add(o);
    return o;
  }
}

export type RiskDecision = { ok: true; order: ApprovedOrder } | { ok: false; reason: string; halt?: boolean };

export class RiskGuard {
  private consumed = new WeakSet<ApprovedOrder>();
  /** Incremented by revokeAll(); approvals from an older epoch are invalid. */
  private epoch = 0;

  constructor(
    private readonly limits: RiskLimits,
    private readonly now: () => number = Date.now,
  ) {}

  get config(): Readonly<RiskLimits> {
    return this.limits;
  }

  /** Emergency stop: every approval issued before now becomes invalid. */
  revokeAll(): void {
    this.epoch++;
  }

  check(intent: OrderIntent, wallet: WalletView, strategy: StrategyLimits, botRunning: boolean): RiskDecision {
    const L = this.limits;
    if (intent.slippageBps > L.maxSlippageBps) return { ok: false, reason: `Slippage ${intent.slippageBps} bps über Limit` };

    if (intent.side === 'sell') {
      if (!(intent.qty > 0)) return { ok: false, reason: 'Ungültige Verkaufsmenge' };
      if (wallet.openQty !== null && intent.qty > wallet.openQty * 1.000001) return { ok: false, reason: 'Mehr verkaufen als gehalten' };
      return this.approve(intent);
    }

    if (!botRunning) return { ok: false, reason: 'Bot läuft nicht' };
    if (wallet.halted) return { ok: false, reason: `Strategie gestoppt: ${wallet.halted}` };
    const dailyLimit = (wallet.startSol * L.dailyLossLimitPct) / 100;
    if (wallet.todayPnlSol <= -dailyLimit) {
      return { ok: false, reason: `Tagesverlust-Limit erreicht (${wallet.todayPnlSol.toFixed(3)} SOL)`, halt: true };
    }
    if (!(intent.sizeSol > 0)) return { ok: false, reason: 'Ungültige Positionsgröße' };
    if (intent.sizeSol > L.maxSolPerTrade) return { ok: false, reason: `Größer als max. ${L.maxSolPerTrade} SOL pro Trade` };
    if (intent.live) {
      if (intent.sizeSol > L.liveMaxSolPerTrade + 1e-12) return { ok: false, reason: `LIVE: größer als max. ${L.liveMaxSolPerTrade} SOL pro Trade (Mini-Phase)` };
      if (wallet.exposureSol + intent.sizeSol > L.liveMaxExposureSol + 1e-12) {
        return { ok: false, reason: `LIVE: max. ${L.liveMaxExposureSol} SOL gesamt im Markt (Mini-Phase)` };
      }
    }
    if (wallet.cashSol - intent.sizeSol < L.minReserveSol) return { ok: false, reason: 'SOL-Reserve für Gebühren würde unterschritten' };
    if (wallet.openPositions >= strategy.maxOpenPositions) return { ok: false, reason: `Max. ${strategy.maxOpenPositions} offene Positionen` };
    const maxExposure = (wallet.equitySol * strategy.maxExposurePct) / 100;
    if (wallet.exposureSol + intent.sizeSol > maxExposure + 1e-9) return { ok: false, reason: `Max. Exposure ${strategy.maxExposurePct} % erreicht` };
    if (wallet.tradesLastHour >= L.maxTradesPerHour) return { ok: false, reason: `Max. ${L.maxTradesPerHour} Trades pro Stunde` };
    if (wallet.holdsMint) return { ok: false, reason: 'Token wird bereits gehalten (kein Nachkaufen)' };
    if (wallet.lastEntryAt !== null && this.now() - wallet.lastEntryAt < L.reentryCooldownMin * 60_000) {
      return { ok: false, reason: 'Token-Cooldown aktiv (kein Wiedereinstieg)' };
    }
    if (wallet.consecutiveFailures >= L.maxConsecutiveFailures) return { ok: false, reason: 'Zu viele fehlgeschlagene Transaktionen in Folge' };
    if (intent.dataAgeSec > L.maxDataAgeSec) return { ok: false, reason: `Marktdaten zu alt (${Math.round(intent.dataAgeSec)} s)` };
    if (intent.priceImpactPct === null) return { ok: false, reason: 'Price Impact unbekannt' };
    if (intent.priceImpactPct > L.maxPriceImpactPct) return { ok: false, reason: `Price Impact ${intent.priceImpactPct.toFixed(2)} % über Limit` };
    return this.approve(intent);
  }

  /**
   * Manual, user-initiated actions (test swap, manual sell of a LIVE position):
   * no bot-state requirement, but hard caps. The caller must have verified the
   * user's password.
   */
  approveManual(intent: OrderIntent): RiskDecision {
    if (intent.slippageBps > this.limits.maxSlippageBps) return { ok: false, reason: 'Slippage über Limit' };
    if (intent.side === 'buy') {
      if (!(intent.sizeSol > 0) || intent.sizeSol > this.limits.manualMaxSol + 1e-12) {
        return { ok: false, reason: `Manuelle Käufe max. ${this.limits.manualMaxSol} SOL` };
      }
    } else if (!(intent.qty > 0)) {
      return { ok: false, reason: 'Ungültige Verkaufsmenge' };
    }
    return this.approve(intent);
  }

  /** Executors MUST call this; throws for forged, reused, revoked or expired orders. */
  consume(order: ApprovedOrder): OrderIntent {
    if (!issued.has(order)) throw new Error('RiskGuard: Order nicht von RiskGuard genehmigt');
    if (this.consumed.has(order)) throw new Error('RiskGuard: Order bereits verwendet');
    const now = this.now();
    if (now > order.expiresAt) throw new Error('RiskGuard: Genehmigung abgelaufen');
    if (order.epoch !== this.epoch) throw new Error('RiskGuard: Genehmigung widerrufen (Not-Aus)');
    this.consumed.add(order);
    return order.intent;
  }

  private approve(intent: OrderIntent): RiskDecision {
    return { ok: true, order: ApprovedOrder.issue(ISSUE, intent, this.now() + this.limits.approvalTtlMs, this.epoch) };
  }
}
