/**
 * Persistent state machine for LIVE orders:
 *   created -> signed -> confirmed | failed | unknown -> (reconciled) confirmed | failed
 * A signature is stored BEFORE sending, so after a crash every in-flight order
 * can be resolved on-chain. While an order for a mint is unresolved, no new
 * order for that mint is allowed (no double buys/sells).
 */
import type { Db } from '../store/db.js';

export type OrderStatus = 'created' | 'signed' | 'confirmed' | 'failed' | 'unknown';

export interface LiveOrderRow {
  id: number;
  purpose: string;
  strategy_id: string | null;
  position_id: number | null;
  side: 'buy' | 'sell';
  mint: string;
  in_amount: string;
  request_id: string | null;
  status: OrderStatus;
  signature: string | null;
  last_valid_block_height: string | null;
  out_amount: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export class LiveOrderStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private ts(): string {
    return new Date(this.now()).toISOString();
  }

  create(o: { purpose: string; strategyId: string | null; positionId: number | null; side: 'buy' | 'sell'; mint: string; inAmount: bigint }): number {
    const ts = this.ts();
    const r = this.db.raw
      .prepare(
        `INSERT INTO live_orders (purpose, strategy_id, position_id, side, mint, in_amount, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?)`,
      )
      .run(o.purpose, o.strategyId, o.positionId, o.side, o.mint, o.inAmount.toString(), ts, ts);
    return Number(r.lastInsertRowid);
  }

  markSigned(id: number, requestId: string, signature: string, lastValidBlockHeight: string | null): void {
    this.db.raw
      .prepare(`UPDATE live_orders SET status = 'signed', request_id = ?, signature = ?, last_valid_block_height = ?, updated_at = ? WHERE id = ?`)
      .run(requestId, signature, lastValidBlockHeight, this.ts(), id);
  }

  resolve(id: number, status: 'confirmed' | 'failed' | 'unknown', u: { outAmount?: bigint | null; error?: string | null } = {}): void {
    this.db.raw
      .prepare(`UPDATE live_orders SET status = ?, out_amount = COALESCE(?, out_amount), error = COALESCE(?, error), updated_at = ? WHERE id = ?`)
      .run(status, u.outAmount?.toString() ?? null, u.error ?? null, this.ts(), id);
  }

  get(id: number): LiveOrderRow | undefined {
    return this.db.raw.prepare('SELECT * FROM live_orders WHERE id = ?').get(id) as unknown as LiveOrderRow | undefined;
  }

  /** Orders that are not final (after a crash: 'created'/'signed' too). */
  unresolved(): LiveOrderRow[] {
    return this.db.raw.prepare(`SELECT * FROM live_orders WHERE status IN ('created', 'signed', 'unknown') ORDER BY id`).all() as unknown as LiveOrderRow[];
  }

  hasUnresolvedFor(mint: string): boolean {
    return Boolean(this.db.raw.prepare(`SELECT 1 FROM live_orders WHERE mint = ? AND status IN ('signed', 'unknown') LIMIT 1`).get(mint));
  }

  recent(limit: number): LiveOrderRow[] {
    return this.db.raw.prepare('SELECT * FROM live_orders ORDER BY id DESC LIMIT ?').all(limit) as unknown as LiveOrderRow[];
  }
}
