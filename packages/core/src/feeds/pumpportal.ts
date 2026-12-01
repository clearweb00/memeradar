/**
 * PumpPortal real-time data (https://pumpportal.fun/data-api/real-time/).
 *
 * - Exactly ONE WebSocket connection (PumpPortal bans clients that open many).
 * - subscribeNewToken / subscribeMigration are free.
 * - subscribeTokenTrade is metered (0.01 SOL per 10,000 messages) and needs an
 *   API key with a funded linked wallet; only used for short observation windows.
 * - Reconnect with exponential backoff + jitter; idle watchdog.
 * The API key is part of the URL query and is never logged (logger redacts it too).
 */
import WebSocket from 'ws';
import type { Logger } from '../infra/logger.js';
import { backoffDelay } from '../infra/backoff.js';

export interface NewTokenEvent {
  mint: string;
  symbol: string | null;
  name: string | null;
  creator: string | null;
  pool: string | null;
  marketCapSol: number | null;
}
export interface MigrationEvent {
  mint: string;
  pool: string | null;
  signature: string | null;
}
export interface TradeEvent {
  mint: string;
  side: 'buy' | 'sell';
  trader: string | null;
  solAmount: number | null;
  tokenAmount: number | null;
  marketCapSol: number | null;
}

export type ParsedMessage =
  | { kind: 'newToken'; data: NewTokenEvent }
  | { kind: 'migration'; data: MigrationEvent }
  | { kind: 'trade'; data: TradeEvent }
  | { kind: 'other' };

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Tolerant parser: PumpPortal's message shapes are not formally specified. */
export function parsePumpPortalMessage(raw: string): ParsedMessage {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { kind: 'other' };
  }
  const mint = str(o.mint);
  if (!o || typeof o !== 'object' || !mint) return { kind: 'other' };
  const tx = str(o.txType)?.toLowerCase() ?? null;
  if (tx === 'create') {
    return {
      kind: 'newToken',
      data: { mint, symbol: str(o.symbol), name: str(o.name), creator: str(o.traderPublicKey), pool: str(o.pool), marketCapSol: num(o.marketCapSol) },
    };
  }
  if (tx === 'buy' || tx === 'sell') {
    return {
      kind: 'trade',
      data: { mint, side: tx, trader: str(o.traderPublicKey), solAmount: num(o.solAmount), tokenAmount: num(o.tokenAmount), marketCapSol: num(o.marketCapSol) },
    };
  }
  if (tx === 'migrate' || tx === 'migration' || (tx === null && (o.pool !== undefined || o.signature !== undefined))) {
    return { kind: 'migration', data: { mint, pool: str(o.pool), signature: str(o.signature) } };
  }
  return { kind: 'other' };
}

export interface PumpPortalStatus {
  connected: boolean;
  lastMessageAt: number | null;
  reconnects: number;
  tradeSubscriptions: number;
  detail: string;
}

export interface PumpPortalFeedOptions {
  url?: string;
  getApiKey: () => string | undefined;
  logger: Logger;
  wantNewTokens: () => boolean;
  onNewToken: (e: NewTokenEvent) => void;
  onMigration: (e: MigrationEvent) => void;
  onTrade?: (e: TradeEvent) => void;
  idleTimeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
}

export class PumpPortalFeed {
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private reconnects = 0;
  private lastMessageAt: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private tradeKeys = new Set<string>();
  private detail = 'gestoppt';
  private unknownLogged = 0;

  constructor(private readonly opts: PumpPortalFeedOptions) {}

  status(): PumpPortalStatus {
    return {
      connected: this.ws?.readyState === WebSocket.OPEN,
      lastMessageAt: this.lastMessageAt,
      reconnects: this.reconnects,
      tradeSubscriptions: this.tradeKeys.size,
      detail: this.detail,
    };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    const idle = this.opts.idleTimeoutMs ?? 120_000;
    this.idleTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN && this.lastMessageAt !== null && Date.now() - this.lastMessageAt > idle) {
        this.opts.logger.warn('pumpportal idle, reconnecting');
        this.ws.terminate();
      }
    }, Math.min(idle, 30_000));
  }

  stop(): void {
    this.stopped = true;
    this.detail = 'gestoppt';
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.reconnectTimer = null;
    this.idleTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  /** Metered: only with an API key. Returns false if not possible. */
  subscribeTrades(mints: string[]): boolean {
    if (!this.opts.getApiKey()) return false;
    const fresh = mints.filter((m) => !this.tradeKeys.has(m));
    fresh.forEach((m) => this.tradeKeys.add(m));
    if (fresh.length > 0) this.send({ method: 'subscribeTokenTrade', keys: fresh });
    return true;
  }

  unsubscribeTrades(mints: string[]): void {
    const gone = mints.filter((m) => this.tradeKeys.delete(m));
    if (gone.length > 0) this.send({ method: 'unsubscribeTokenTrade', keys: gone });
  }

  private url(): string {
    const base = this.opts.url ?? 'wss://pumpportal.fun/api/data';
    const key = this.opts.getApiKey();
    return key ? `${base}?api-key=${encodeURIComponent(key)}` : base;
  }

  private connect(): void {
    if (this.stopped || this.ws) return; // never more than one connection
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    this.detail = 'verbinde …';
    const ws = new Impl(this.url());
    this.ws = ws;
    ws.on('open', () => {
      this.attempt = 0;
      this.detail = 'verbunden';
      this.lastMessageAt = Date.now();
      this.send({ method: 'subscribeMigration' });
      if (this.opts.wantNewTokens()) this.send({ method: 'subscribeNewToken' });
      if (this.tradeKeys.size > 0 && this.opts.getApiKey()) this.send({ method: 'subscribeTokenTrade', keys: [...this.tradeKeys] });
      this.opts.logger.info('pumpportal connected');
    });
    ws.on('message', (data) => {
      this.lastMessageAt = Date.now();
      const msg = parsePumpPortalMessage(String(data));
      if (msg.kind === 'newToken') this.opts.onNewToken(msg.data);
      else if (msg.kind === 'migration') this.opts.onMigration(msg.data);
      else if (msg.kind === 'trade') this.opts.onTrade?.(msg.data);
      else if (this.unknownLogged < 5) {
        this.unknownLogged++;
        this.opts.logger.debug('pumpportal message ignored', { sample: String(data).slice(0, 200) });
      }
    });
    ws.on('error', (err) => {
      this.detail = `Fehler: ${err.message}`;
    });
    ws.on('close', () => {
      this.ws = null;
      if (this.stopped) return;
      this.reconnects++;
      const delay = Math.max(1000, backoffDelay(this.attempt++, 1000, 60_000));
      this.detail = `getrennt, neuer Versuch in ${Math.round(delay / 1000)} s`;
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private send(payload: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
  }
}
