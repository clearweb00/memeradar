/**
 * Persistence for the paper bot: candidates, strategy wallets, positions, fills.
 * Survives restarts; open positions are resumed by the engine.
 */
import type { Candidate, FilterResult, Position, ScorePart, TradeEvent } from '@memeradar/shared';
import type { Db } from '../store/db.js';
import { exitLevels } from './exits.js';
import type { Features } from './features.js';
import type { StrategyConfig } from './strategy.js';
import type { WalletView } from './risk.js';

interface PositionRow {
  id: number;
  strategy_id: string;
  mint: string;
  symbol: string | null;
  decimals: number;
  mode: 'PAPER' | 'LIVE';
  status: 'open' | 'closed';
  opened_at: string;
  closed_at: string | null;
  qty: number;
  qty_open: number;
  cost_sol: number;
  entry_price_sol: number;
  high_price_sol: number;
  last_high_at: string;
  last_price_sol: number | null;
  last_price_at: string | null;
  last_liquidity_usd: number | null;
  entry_liquidity_usd: number | null;
  exit_cost_pct: number;
  tp1_done: number;
  proceeds_sol: number;
  exit_reason: string | null;
  entry_reason: string | null;
  score: number | null;
  token_program: string | null;
}
export type { PositionRow };

const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const JSON_FEATURE_KEYS: (keyof Features)[] = [
  'launchpad', 'sinceGraduationMin', 'graduationMin', 'liquidityUsd', 'top10Pct', 'devPct', 'insiderPct', 'traders5m',
  'netBuyers5m', 'organicScore', 'holderCount', 'holderChange5mPct', 'priceChange5mPct', 'rugScore', 'devMints',
  'buyImpactPct', 'sellImpactPct', 'roundTripLossPct', 'dexId', 'mcapUsd',
];

export function compactFeatures(f: Features): Record<string, number | string | boolean | null> {
  const out: Record<string, number | string | boolean | null> = {};
  for (const k of JSON_FEATURE_KEYS) {
    const v = f[k];
    out[k] = typeof v === 'number' ? Math.round(v * 1000) / 1000 : (v as string | boolean | null);
  }
  return out;
}

export class PaperStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  // ------------------------------------------------------------ tokens / candidates
  markSeen(mint: string, info: { symbol: string | null; name: string | null; source: string; launchpad: string | null; creator: string | null }): boolean {
    const r = this.db.raw
      .prepare('INSERT OR IGNORE INTO seen_tokens (mint, symbol, name, source, launchpad, creator, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(mint, info.symbol, info.name, info.source, info.launchpad, info.creator, new Date(this.now()).toISOString());
    return r.changes > 0;
  }

  createCandidate(c: { mint: string; strategyId: string; symbol: string | null; name: string | null; source: string }): number | null {
    const r = this.db.raw
      .prepare(
        `INSERT OR IGNORE INTO candidates (mint, strategy_id, symbol, name, source, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'observing', ?)`,
      )
      .run(c.mint, c.strategyId, c.symbol, c.name, c.source, new Date(this.now()).toISOString());
    return r.changes > 0 ? Number(r.lastInsertRowid) : null;
  }

  updateCandidate(
    id: number,
    u: { status: Candidate['status']; stage: string | null; reason: string | null; score: number | null; scoreParts: ScorePart[]; filters: FilterResult[]; features: Record<string, unknown> },
  ): void {
    const decided = u.status === 'observing' ? null : new Date(this.now()).toISOString();
    this.db.raw
      .prepare(
        `UPDATE candidates SET status = ?, stage = ?, reason = ?, score = ?, score_parts = ?, filters = ?, features = ?,
           decided_at = COALESCE(decided_at, ?) WHERE id = ?`,
      )
      .run(u.status, u.stage, u.reason, u.score, JSON.stringify(u.scoreParts), JSON.stringify(u.filters), JSON.stringify(u.features), decided, id);
  }

  /** Candidates left 'observing' by a previous run are closed on start. */
  expireStaleObserving(): number {
    return Number(
      this.db.raw
        .prepare(`UPDATE candidates SET status = 'expired', reason = 'Neustart während Beobachtung', decided_at = ? WHERE status = 'observing'`)
        .run(new Date(this.now()).toISOString()).changes,
    );
  }

  candidate(id: number): Candidate | undefined {
    const r = this.db.raw.prepare('SELECT * FROM candidates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.toCandidate(r) : undefined;
  }

  candidates(limit: number): Candidate[] {
    return (this.db.raw.prepare('SELECT * FROM candidates ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) =>
      this.toCandidate(r),
    );
  }

  candidateCounts(sinceMs: number): { seen: number; rejected: number; bought: number; expired: number } {
    const rows = this.db.raw
      .prepare('SELECT status, COUNT(*) AS n FROM candidates WHERE created_at >= ? GROUP BY status')
      .all(new Date(sinceMs).toISOString()) as { status: string; n: number }[];
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    return {
      seen: rows.reduce((s, r) => s + r.n, 0),
      rejected: by.rejected ?? 0,
      bought: by.bought ?? 0,
      expired: by.expired ?? 0,
    };
  }

  private toCandidate(r: Record<string, unknown>): Candidate {
    return {
      id: r.id as number,
      mint: r.mint as string,
      symbol: (r.symbol as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      source: r.source as string,
      strategyId: r.strategy_id as string,
      status: r.status as Candidate['status'],
      stage: (r.stage as string | null) ?? null,
      reason: (r.reason as string | null) ?? null,
      score: (r.score as number | null) ?? null,
      scoreParts: JSON.parse(r.score_parts as string) as ScorePart[],
      filters: JSON.parse(r.filters as string) as FilterResult[],
      features: JSON.parse(r.features as string) as Candidate['features'],
      createdAt: r.created_at as string,
      decidedAt: (r.decided_at as string | null) ?? null,
    };
  }

  // ------------------------------------------------------------ wallets
  ensureWallet(strategyId: string, startSol: number): void {
    this.db.raw
      .prepare('INSERT OR IGNORE INTO paper_wallets (strategy_id, start_sol, cash_sol, created_at) VALUES (?, ?, ?, ?)')
      .run(strategyId, startSol, startSol, new Date(this.now()).toISOString());
  }

  wallet(strategyId: string): { startSol: number; cashSol: number; haltedReason: string | null; haltedDay: string | null; failures: number } {
    const r = this.db.raw.prepare('SELECT * FROM paper_wallets WHERE strategy_id = ?').get(strategyId) as
      | { start_sol: number; cash_sol: number; halted_reason: string | null; halted_day: string | null; consecutive_failures: number }
      | undefined;
    if (!r) throw new Error(`Unknown paper wallet ${strategyId}`);
    return { startSol: r.start_sol, cashSol: r.cash_sol, haltedReason: r.halted_reason, haltedDay: r.halted_day, failures: r.consecutive_failures };
  }

  halt(strategyId: string, reason: string): void {
    this.db.raw.prepare('UPDATE paper_wallets SET halted_reason = ?, halted_day = ? WHERE strategy_id = ?').run(reason, dayKey(this.now()), strategyId);
  }

  recordFailure(strategyId: string, failed: boolean): void {
    this.db.raw
      .prepare(`UPDATE paper_wallets SET consecutive_failures = CASE WHEN ? THEN consecutive_failures + 1 ELSE 0 END WHERE strategy_id = ?`)
      .run(failed ? 1 : 0, strategyId);
  }

  /** Risk view of a strategy wallet (marks from the last known prices). */
  walletView(strategyId: string, mint: string | null): WalletView {
    const w = this.wallet(strategyId);
    const open = this.openPositions(strategyId, 'PAPER');
    const value = (p: PositionRow) => (p.last_price_sol ?? p.entry_price_sol) * p.qty_open * (1 - p.exit_cost_pct / 100);
    const openValue = open.reduce((s, p) => s + value(p), 0);
    const exposure = open.reduce((s, p) => s + (p.cost_sol * p.qty_open) / p.qty, 0);
    const now = this.now();
    const since = new Date(startOfDay(now)).toISOString();
    const realizedToday = this.realizedSince(strategyId, since, 'PAPER');
    const unrealized = open.reduce((s, p) => s + value(p) - (p.cost_sol * p.qty_open) / p.qty, 0);
    const trades = this.db.raw
      .prepare(`SELECT COUNT(*) AS n FROM fills f JOIN positions p ON p.id = f.position_id WHERE f.strategy_id = ? AND f.side = 'buy' AND f.ts >= ? AND p.mode = 'PAPER'`)
      .get(strategyId, new Date(now - 3600_000).toISOString()) as { n: number };
    const last = mint
      ? (this.db.raw.prepare(`SELECT MAX(opened_at) AS t FROM positions WHERE strategy_id = ? AND mint = ? AND mode = 'PAPER'`).get(strategyId, mint) as { t: string | null })
      : { t: null };
    const held = mint ? open.find((p) => p.mint === mint) : undefined;
    const halted = w.haltedReason && w.haltedDay === dayKey(now) ? w.haltedReason : null;
    return {
      startSol: w.startSol,
      cashSol: w.cashSol,
      equitySol: w.cashSol + openValue,
      openPositions: open.length,
      exposureSol: exposure,
      todayPnlSol: realizedToday + unrealized,
      tradesLastHour: trades.n,
      consecutiveFailures: w.failures,
      lastEntryAt: last.t ? Date.parse(last.t) : null,
      holdsMint: Boolean(held),
      openQty: held ? held.qty_open : null,
      halted,
    };
  }

  /**
   * Risk view for REAL money: cash = bot wallet SOL balance; exposure, daily
   * PnL and trade counts over ALL strategies' LIVE positions (global caps).
   * The daily loss limit refers to `liveBudgetSol` (Mini-LIVE budget).
   */
  liveWalletView(strategyId: string, mint: string | null, solBalance: number, liveBudgetSol: number): WalletView {
    const w = this.wallet(strategyId);
    const open = this.openPositions(undefined, 'LIVE');
    const value = (p: PositionRow) => (p.last_price_sol ?? p.entry_price_sol) * p.qty_open * (1 - p.exit_cost_pct / 100);
    const remainingCost = (p: PositionRow) => (p.cost_sol * p.qty_open) / p.qty;
    const now = this.now();
    const since = new Date(startOfDay(now)).toISOString();
    const realizedToday = (
      this.db.raw
        .prepare(
          `SELECT f.sol_amount, f.qty, p.cost_sol, p.qty AS pqty FROM fills f JOIN positions p ON p.id = f.position_id
           WHERE f.side = 'sell' AND f.ts >= ? AND p.mode = 'LIVE'`,
        )
        .all(since) as { sol_amount: number; qty: number; cost_sol: number; pqty: number }[]
    ).reduce((s, r) => s + r.sol_amount - (r.cost_sol * r.qty) / r.pqty, 0);
    const trades = this.db.raw
      .prepare(`SELECT COUNT(*) AS n FROM fills f JOIN positions p ON p.id = f.position_id WHERE f.side = 'buy' AND f.ts >= ? AND p.mode = 'LIVE'`)
      .get(new Date(now - 3600_000).toISOString()) as { n: number };
    const last = mint
      ? (this.db.raw.prepare(`SELECT MAX(opened_at) AS t FROM positions WHERE mint = ? AND mode = 'LIVE'`).get(mint) as { t: string | null })
      : { t: null };
    const held = mint ? open.find((p) => p.mint === mint) : undefined;
    const halted = w.haltedReason && w.haltedDay === dayKey(now) ? w.haltedReason : null;
    return {
      startSol: liveBudgetSol,
      cashSol: solBalance,
      equitySol: solBalance + open.reduce((s, p) => s + value(p), 0),
      openPositions: open.filter((p) => p.strategy_id === strategyId).length,
      exposureSol: open.reduce((s, p) => s + remainingCost(p), 0),
      todayPnlSol: realizedToday + open.reduce((s, p) => s + value(p) - remainingCost(p), 0),
      tradesLastHour: trades.n,
      consecutiveFailures: w.failures,
      lastEntryAt: last.t ? Date.parse(last.t) : null,
      holdsMint: Boolean(held),
      openQty: held ? held.qty_open : null,
      halted,
    };
  }

  /** Realized PnL of sells since `isoTs` (proceeds minus proportional cost). */
  realizedSince(strategyId: string, isoTs: string, mode: 'PAPER' | 'LIVE' = 'PAPER'): number {
    const rows = this.db.raw
      .prepare(
        `SELECT f.sol_amount, f.qty, p.cost_sol, p.qty AS pqty FROM fills f JOIN positions p ON p.id = f.position_id
         WHERE f.strategy_id = ? AND f.side = 'sell' AND f.ts >= ? AND p.mode = ?`,
      )
      .all(strategyId, isoTs, mode) as { sol_amount: number; qty: number; cost_sol: number; pqty: number }[];
    return rows.reduce((s, r) => s + r.sol_amount - (r.cost_sol * r.qty) / r.pqty, 0);
  }

  /** Closed PnLs (SOL) in chronological order – input for the LIVE gate. */
  closedPnls(strategyId: string, mode: 'PAPER' | 'LIVE' = 'PAPER'): number[] {
    return (
      this.db.raw
        .prepare(`SELECT proceeds_sol - cost_sol AS pnl FROM positions WHERE strategy_id = ? AND status = 'closed' AND mode = ? ORDER BY closed_at, id`)
        .all(strategyId, mode) as { pnl: number }[]
    ).map((r) => r.pnl);
  }

  // ------------------------------------------------------------ positions & fills
  openPosition(p: {
    strategyId: string;
    mint: string;
    symbol: string | null;
    decimals: number;
    qty: number;
    costSol: number;
    priceSol: number;
    liquidityUsd: number | null;
    exitCostPct: number;
    entryReason: string;
    score: number | null;
    features: Record<string, unknown>;
    fill: { feeSol: number; source: string; solUsd: number | null; usdPerEur: number | null };
    mode?: 'PAPER' | 'LIVE';
    tokenProgram?: string | null;
  }): { positionId: number; fillId: number } {
    const mode = p.mode ?? 'PAPER';
    return this.db.transaction(() => {
      const ts = new Date(this.now()).toISOString();
      const entryPrice = p.costSol / p.qty; // cost basis incl. fees
      const r = this.db.raw
        .prepare(
          `INSERT INTO positions (strategy_id, mint, symbol, decimals, mode, status, opened_at, qty, qty_open, cost_sol, entry_price_sol,
             high_price_sol, last_high_at, last_price_sol, last_price_at, last_liquidity_usd, entry_liquidity_usd, exit_cost_pct, entry_reason, score, features, token_program)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          p.strategyId, p.mint, p.symbol, p.decimals, mode, ts, p.qty, p.qty, p.costSol, entryPrice, p.priceSol, ts, p.priceSol, ts,
          p.liquidityUsd, p.liquidityUsd, p.exitCostPct, p.entryReason, p.score, JSON.stringify(p.features), p.tokenProgram ?? null,
        );
      const positionId = Number(r.lastInsertRowid);
      if (mode === 'PAPER') this.db.raw.prepare('UPDATE paper_wallets SET cash_sol = cash_sol - ? WHERE strategy_id = ?').run(p.costSol, p.strategyId);
      const f = this.db.raw
        .prepare(
          `INSERT INTO fills (position_id, strategy_id, ts, side, qty, sol_amount, price_sol, fee_sol, source, reason, pnl_pct, sol_usd, usd_per_eur)
           VALUES (?, ?, ?, 'buy', ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(positionId, p.strategyId, ts, p.qty, p.costSol, entryPrice, p.fill.feeSol, p.fill.source, p.entryReason, p.fill.solUsd, p.fill.usdPerEur);
      return { positionId, fillId: Number(f.lastInsertRowid) };
    });
  }

  /** Records a (partial) sell. Closes the position when nothing is left. */
  sell(
    positionId: number,
    s: { qty: number; proceedsSol: number; feeSol: number; source: string; reason: string; solUsd: number | null; usdPerEur: number | null; tp1?: boolean },
  ): { fillId: number; closed: boolean; pnlPct: number } {
    return this.db.transaction(() => {
      const p = this.position(positionId);
      if (!p || p.status !== 'open') throw new Error('Position nicht offen');
      const qty = Math.min(s.qty, p.qty_open);
      const costPart = (p.cost_sol * qty) / p.qty;
      const pnlPct = costPart > 0 ? (s.proceedsSol / costPart - 1) * 100 : 0;
      const ts = new Date(this.now()).toISOString();
      const left = p.qty_open - qty;
      const closed = left <= p.qty * 1e-9;
      const f = this.db.raw
        .prepare(
          `INSERT INTO fills (position_id, strategy_id, ts, side, qty, sol_amount, price_sol, fee_sol, source, reason, pnl_pct, sol_usd, usd_per_eur)
           VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(positionId, p.strategy_id, ts, qty, s.proceedsSol, s.proceedsSol / qty, s.feeSol, s.source, s.reason, pnlPct, s.solUsd, s.usdPerEur);
      this.db.raw
        .prepare(
          `UPDATE positions SET qty_open = ?, proceeds_sol = proceeds_sol + ?, tp1_done = CASE WHEN ? THEN 1 ELSE tp1_done END,
             status = ?, closed_at = ?, exit_reason = CASE WHEN ? THEN ? ELSE exit_reason END WHERE id = ?`,
        )
        .run(closed ? 0 : left, s.proceedsSol, s.tp1 ? 1 : 0, closed ? 'closed' : 'open', closed ? ts : null, closed ? 1 : 0, s.reason, positionId);
      if (p.mode === 'PAPER') this.db.raw.prepare('UPDATE paper_wallets SET cash_sol = cash_sol + ? WHERE strategy_id = ?').run(s.proceedsSol, p.strategy_id);
      return { fillId: Number(f.lastInsertRowid), closed, pnlPct };
    });
  }

  updateMark(positionId: number, priceSol: number | null, liquidityUsd: number | null): void {
    const ts = new Date(this.now()).toISOString();
    this.db.raw
      .prepare(
        `UPDATE positions SET
           last_price_sol = COALESCE(?, last_price_sol),
           last_price_at = CASE WHEN ? IS NULL THEN last_price_at ELSE ? END,
           last_liquidity_usd = COALESCE(?, last_liquidity_usd),
           last_high_at = CASE WHEN ? > high_price_sol THEN ? ELSE last_high_at END,
           high_price_sol = MAX(high_price_sol, COALESCE(?, 0))
         WHERE id = ?`,
      )
      .run(priceSol, priceSol, ts, liquidityUsd, priceSol ?? 0, ts, priceSol, positionId);
  }

  position(id: number): PositionRow | undefined {
    return this.db.raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as unknown as PositionRow | undefined;
  }

  openPositions(strategyId?: string, mode?: 'PAPER' | 'LIVE'): PositionRow[] {
    const rows = (
      strategyId
        ? this.db.raw.prepare(`SELECT * FROM positions WHERE status = 'open' AND strategy_id = ? ORDER BY id`).all(strategyId)
        : this.db.raw.prepare(`SELECT * FROM positions WHERE status = 'open' ORDER BY id`).all()
    ) as unknown as PositionRow[];
    return mode ? rows.filter((r) => r.mode === mode) : rows;
  }

  recentPositions(limit: number): PositionRow[] {
    return this.db.raw
      .prepare(`SELECT * FROM positions ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, id DESC LIMIT ?`)
      .all(limit) as unknown as PositionRow[];
  }

  toPosition(r: PositionRow, cfg: StrategyConfig | undefined): Position {
    const remainingCost = (r.cost_sol * r.qty_open) / r.qty;
    const valueSol = r.last_price_sol === null || r.status === 'closed' ? null : r.last_price_sol * r.qty_open * (1 - r.exit_cost_pct / 100);
    const pnlSol = r.status === 'closed' ? r.proceeds_sol - r.cost_sol : valueSol === null ? null : valueSol + r.proceeds_sol - r.cost_sol;
    const levels = cfg
      ? exitLevels(
          {
            entryPriceSol: r.entry_price_sol,
            qtyOpen: r.qty_open,
            highPriceSol: r.high_price_sol,
            lastHighAt: Date.parse(r.last_high_at),
            openedAt: Date.parse(r.opened_at),
            tp1Done: r.tp1_done === 1,
            entryLiquidityUsd: r.entry_liquidity_usd,
          },
          cfg.exits,
          r.exit_cost_pct,
        )
      : { stopPriceSol: 0, tp1PriceSol: null };
    return {
      id: r.id,
      strategyId: r.strategy_id,
      mint: r.mint,
      symbol: r.symbol,
      mode: r.mode,
      status: r.status,
      openedAt: r.opened_at,
      closedAt: r.closed_at,
      qty: r.qty,
      qtyOpen: r.qty_open,
      costSol: r.cost_sol,
      entryPriceSol: r.entry_price_sol,
      lastPriceSol: r.last_price_sol,
      lastPriceAt: r.last_price_at,
      highPriceSol: r.high_price_sol,
      valueSol,
      realizedSol: r.proceeds_sol - (r.cost_sol - remainingCost),
      pnlSol,
      pnlPct: pnlSol === null ? null : (pnlSol / r.cost_sol) * 100,
      stopPriceSol: levels.stopPriceSol,
      tp1PriceSol: levels.tp1PriceSol,
      tp1Done: r.tp1_done === 1,
      exitReason: r.exit_reason,
      entryReason: r.entry_reason,
      score: r.score,
    };
  }

  trades(limit: number): TradeEvent[] {
    const rows = this.db.raw
      .prepare(
        `SELECT f.*, p.mint, p.symbol, p.mode FROM fills f JOIN positions p ON p.id = f.position_id ORDER BY f.id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.toTrade(r));
  }

  trade(fillId: number): TradeEvent | undefined {
    const r = this.db.raw
      .prepare(`SELECT f.*, p.mint, p.symbol, p.mode FROM fills f JOIN positions p ON p.id = f.position_id WHERE f.id = ?`)
      .get(fillId) as Record<string, unknown> | undefined;
    return r ? this.toTrade(r) : undefined;
  }

  private toTrade(r: Record<string, unknown>): TradeEvent {
    return {
      id: r.id as number,
      ts: r.ts as string,
      positionId: r.position_id as number,
      strategyId: r.strategy_id as string,
      mint: r.mint as string,
      symbol: (r.symbol as string | null) ?? null,
      side: r.side as 'buy' | 'sell',
      solAmount: r.sol_amount as number,
      qty: r.qty as number,
      priceSol: r.price_sol as number,
      feeSol: r.fee_sol as number,
      reason: r.reason as string,
      pnlPct: (r.pnl_pct as number | null) ?? null,
      source: r.source as string,
      mode: r.mode as 'PAPER' | 'LIVE',
    };
  }

  /** Closed-trade statistics per strategy (position level). */
  stats(strategyId: string): { closed: number; realizedSol: number; winRate: number | null; expectancySol: number | null; profitFactor: number | null } {
    const rows = this.db.raw
      .prepare(`SELECT proceeds_sol - cost_sol AS pnl FROM positions WHERE strategy_id = ? AND status = 'closed' AND mode = 'PAPER'`)
      .all(strategyId) as { pnl: number }[];
    const n = rows.length;
    if (n === 0) return { closed: 0, realizedSol: 0, winRate: null, expectancySol: null, profitFactor: null };
    const wins = rows.filter((r) => r.pnl > 0);
    const gross = wins.reduce((s, r) => s + r.pnl, 0);
    const loss = -rows.filter((r) => r.pnl <= 0).reduce((s, r) => s + r.pnl, 0);
    const total = rows.reduce((s, r) => s + r.pnl, 0);
    return {
      closed: n,
      realizedSol: total + this.partialRealized(strategyId),
      winRate: wins.length / n,
      expectancySol: total / n,
      profitFactor: loss > 0 ? gross / loss : null,
    };
  }

  /** Realized PnL from partial sells of still-open positions. */
  private partialRealized(strategyId: string): number {
    return this.openPositions(strategyId, 'PAPER').reduce((s, p) => s + p.proceeds_sol - (p.cost_sol * (p.qty - p.qty_open)) / p.qty, 0);
  }

  // ------------------------------------------------------------ per-token views (M3)
  setPairAddress(mint: string, pairAddress: string): void {
    this.db.raw.prepare('UPDATE seen_tokens SET pair_address = ? WHERE mint = ? AND (pair_address IS NULL OR pair_address != ?)').run(pairAddress, mint, pairAddress);
  }

  tokenInfo(mint: string): { symbol: string | null; name: string | null; pairAddress: string | null } | undefined {
    const r = this.db.raw.prepare('SELECT symbol, name, pair_address FROM seen_tokens WHERE mint = ?').get(mint) as
      | { symbol: string | null; name: string | null; pair_address: string | null }
      | undefined;
    return r ? { symbol: r.symbol, name: r.name, pairAddress: r.pair_address } : undefined;
  }

  candidatesForMint(mint: string): Candidate[] {
    return (this.db.raw.prepare('SELECT * FROM candidates WHERE mint = ? ORDER BY id DESC LIMIT 20').all(mint) as Record<string, unknown>[]).map((r) =>
      this.toCandidate(r),
    );
  }

  positionsForMint(mint: string): PositionRow[] {
    return this.db.raw.prepare('SELECT * FROM positions WHERE mint = ? ORDER BY id DESC LIMIT 20').all(mint) as unknown as PositionRow[];
  }

  tradesForMint(mint: string): TradeEvent[] {
    const rows = this.db.raw
      .prepare(`SELECT f.*, p.mint, p.symbol, p.mode FROM fills f JOIN positions p ON p.id = f.position_id WHERE p.mint = ? ORDER BY f.id DESC LIMIT 100`)
      .all(mint) as Record<string, unknown>[];
    return rows.map((r) => this.toTrade(r));
  }
}
