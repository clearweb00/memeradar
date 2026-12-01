/**
 * Local core API: HTTP + WebSocket, bound to 127.0.0.1 only.
 *
 * Security:
 * - Every request needs `Authorization: Bearer <token>` (WebSocket: sub-protocol
 *   `auth.<token>`, since browsers cannot set headers). Compared in constant time.
 * - Host header must be loopback (DNS-rebinding protection).
 * - Origin, if present, must be allow-listed.
 * - JSON bodies only, max 64 KiB, validated with zod.
 * - No endpoint ever returns secret values.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_PREFIX,
  BotCommandSchema,
  ChartTfSchema,
  HistoryRangeSchema,
  SetMainWalletRequestSchema,
  WS_AUTH_PREFIX,
  WS_PROTOCOL,
  type ApiErrorCode,
  type BotStatus,
  type BotWalletStatus,
  type Candidate,
  type ChartData,
  type ChartTf,
  type FeedEvent,
  type NotificationSettings,
  type TokenDetail,
  type Health,
  type Position,
  type TradeEvent,
  type Settings,
  type HistoryRange,
  type StreamEvent,
  type WalletHistory,
  type WalletOverview,
} from '@memeradar/shared';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';

const Password = z.string().min(1).max(256);
const PasswordBody = z.object({ password: Password });
const ImportBody = z.object({ secret: z.string().min(1).max(2000), password: Password });
const WhitelistBody = z.object({ address: z.string().max(100), password: Password });
const WithdrawBody = z.object({ amountSol: z.union([z.number().positive().max(1_000_000), z.literal('max')]), password: Password });
const ModeBody = z.object({ mode: z.enum(['PAPER', 'LIVE']), password: Password.optional(), acknowledge: z.boolean().optional() });
const EmergencyBody = z.object({ sellAll: z.boolean() });
import type { Logger } from '../infra/logger.js';

const MAX_BODY_BYTES = 64 * 1024;

export interface ApiHandlers {
  health(): Health;
  settings(): Settings;
  setMainWallet(address: string): Promise<Settings>;
  mainWallet(refresh: boolean): Promise<WalletOverview | undefined>;
  mainWalletHistory(range: HistoryRange): WalletHistory;
  botStatus(): BotStatus;
  botCommand(command: 'start' | 'pause' | 'stop'): BotStatus;
  candidates(limit: number): Candidate[];
  positions(limit: number): Position[];
  trades(limit: number): TradeEvent[];
  sellPosition(id: number): Promise<Position>;
  strategies(): unknown;
  tokenDetail(mint: string): Promise<TokenDetail>;
  tokenChart(mint: string, tf: ChartTf): Promise<ChartData>;
  events(limit: number): FeedEvent[];
  notificationSettings(): NotificationSettings;
  setNotificationSettings(input: unknown): NotificationSettings;
  testNotifications(): Promise<{ toast: boolean; telegram: string }>;
  botWallet(): Promise<BotWalletStatus>;
  botWalletCreate(password: string): Promise<{ address: string; backupSecret: string }>;
  botWalletImport(secret: string, password: string): Promise<{ address: string }>;
  botWalletUnlock(password: string): Promise<BotWalletStatus>;
  botWalletLock(): Promise<BotWalletStatus>;
  botWalletExport(password: string): Promise<{ backupSecret: string }>;
  whitelistSet(address: string, password: string): Promise<BotWalletStatus>;
  whitelistCancel(): Promise<BotWalletStatus>;
  withdraw(amountSol: number | 'max', password: string): Promise<{ signature: string; amountSol: number; to: string }>;
  testSwap(password: string): Promise<{ buySignature: string; sellSignature: string; costSol: number }>;
  setMode(mode: 'PAPER' | 'LIVE', password: string | undefined, acknowledge: boolean): Promise<BotStatus>;
  emergency(sellAll: boolean): Promise<BotStatus>;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function generateApiToken(): string {
  return randomBytes(32).toString('hex');
}

function tokenMatches(expected: Buffer, provided: string | undefined): boolean {
  if (!provided) return false;
  const got = Buffer.from(provided, 'utf8');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export interface ApiServerOptions {
  host: '127.0.0.1';
  port: number;
  token: string;
  allowedOrigins: string[];
  handlers: ApiHandlers;
  logger: Logger;
}

export class ApiServer {
  private server: Server;
  private wss: WebSocketServer;
  private readonly token: Buffer;
  private clients = new Set<WebSocket>();

  constructor(private readonly opts: ApiServerOptions) {
    if (opts.token.length < 32) throw new Error('API token too short');
    this.token = Buffer.from(opts.token, 'utf8');
    this.server = createServer((req, res) => void this.handle(req, res));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_BODY_BYTES,
      handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
    });
    this.server.on('upgrade', (req, socket, head) => {
      const reject = (status: number) => {
        socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      if (!this.checkHostAndOrigin(req)) return reject(403);
      if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== `${API_PREFIX}/stream`) return reject(403);
      const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
      const auth = protocols.find((p) => p.startsWith(WS_AUTH_PREFIX))?.slice(WS_AUTH_PREFIX.length);
      if (!protocols.includes(WS_PROTOCOL) || !tokenMatches(this.token, auth)) return reject(401);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.opts.port, this.opts.host, () => resolve());
    });
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.terminate();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  broadcast(event: StreamEvent): void {
    const msg = JSON.stringify(event);
    for (const c of this.clients) if (c.readyState === c.OPEN) c.send(msg);
  }

  private onConnection(ws: WebSocket): void {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
    // Clients only listen; inbound messages are ignored.
    ws.send(JSON.stringify({ type: 'hello', data: this.opts.handlers.health() } satisfies StreamEvent));
  }

  private checkHostAndOrigin(req: IncomingMessage): boolean {
    const host = req.headers.host ?? '';
    if (!LOOPBACK_HOST.test(host)) return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    return this.opts.allowedOrigins.includes(origin);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const origin = req.headers.origin;
    if (origin && this.opts.allowedOrigins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
    }
    try {
      if (!this.checkHostAndOrigin(req)) throw new HttpError(403, 'FORBIDDEN', 'Host/Origin nicht erlaubt');
      if (req.method === 'OPTIONS') {
        // CORS preflight for the dev renderer origin; carries no auth by design.
        res.setHeader('access-control-allow-methods', 'GET, PUT, POST');
        res.setHeader('access-control-allow-headers', 'authorization, content-type');
        res.writeHead(204).end();
        return;
      }
      const auth = req.headers.authorization;
      const provided = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
      if (!tokenMatches(this.token, provided)) throw new HttpError(401, 'UNAUTHORIZED', 'Nicht autorisiert');

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;
      const h = this.opts.handlers;
      switch (route) {
        case `GET ${API_PREFIX}/health`:
          return this.json(res, 200, h.health());
        case `GET ${API_PREFIX}/settings`:
          return this.json(res, 200, h.settings());
        case `PUT ${API_PREFIX}/settings/main-wallet`: {
          const body = SetMainWalletRequestSchema.safeParse(await this.readJson(req));
          if (!body.success) throw new HttpError(400, 'BAD_REQUEST', 'Ungültige Anfrage');
          return this.json(res, 200, await h.setMainWallet(body.data.address));
        }
        case `GET ${API_PREFIX}/wallets/main`: {
          const overview = await h.mainWallet(url.searchParams.get('refresh') === '1');
          if (!overview) throw new HttpError(404, 'NO_MAIN_WALLET', 'Keine Hauptwallet hinterlegt');
          return this.json(res, 200, overview);
        }
        case `GET ${API_PREFIX}/wallets/main/history`: {
          const range = HistoryRangeSchema.safeParse(url.searchParams.get('range') ?? '24h');
          if (!range.success) throw new HttpError(400, 'BAD_REQUEST', 'Ungültiger Zeitraum');
          return this.json(res, 200, h.mainWalletHistory(range.data));
        }
        case `GET ${API_PREFIX}/bot/status`:
          return this.json(res, 200, h.botStatus());
        case `POST ${API_PREFIX}/bot/command`: {
          const body = BotCommandSchema.safeParse(await this.readJson(req));
          if (!body.success) throw new HttpError(400, 'BAD_REQUEST', 'Ungültiger Befehl');
          return this.json(res, 200, h.botCommand(body.data.command));
        }
        case `GET ${API_PREFIX}/bot/candidates`:
          return this.json(res, 200, h.candidates(limitParam(url, 200)));
        case `GET ${API_PREFIX}/bot/positions`:
          return this.json(res, 200, h.positions(limitParam(url, 200)));
        case `GET ${API_PREFIX}/bot/trades`:
          return this.json(res, 200, h.trades(limitParam(url, 500)));
        case `GET ${API_PREFIX}/bot/strategies`:
          return this.json(res, 200, h.strategies());
        case `GET ${API_PREFIX}/events`:
          return this.json(res, 200, h.events(limitParam(url, 500)));
        case `GET ${API_PREFIX}/settings/notifications`:
          return this.json(res, 200, h.notificationSettings());
        case `PUT ${API_PREFIX}/settings/notifications`:
          return this.json(res, 200, h.setNotificationSettings(await this.readJson(req)));
        case `POST ${API_PREFIX}/notifications/test`:
          return this.json(res, 200, await h.testNotifications());
        case `GET ${API_PREFIX}/wallet/bot`:
          return this.json(res, 200, await h.botWallet());
        case `POST ${API_PREFIX}/wallet/bot/create`:
          return this.json(res, 200, await h.botWalletCreate(this.parse(PasswordBody, await this.readJson(req)).password));
        case `POST ${API_PREFIX}/wallet/bot/import`: {
          const b = this.parse(ImportBody, await this.readJson(req));
          return this.json(res, 200, await h.botWalletImport(b.secret, b.password));
        }
        case `POST ${API_PREFIX}/wallet/bot/unlock`:
          return this.json(res, 200, await h.botWalletUnlock(this.parse(PasswordBody, await this.readJson(req)).password));
        case `POST ${API_PREFIX}/wallet/bot/lock`:
          return this.json(res, 200, await h.botWalletLock());
        case `POST ${API_PREFIX}/wallet/bot/export`:
          return this.json(res, 200, await h.botWalletExport(this.parse(PasswordBody, await this.readJson(req)).password));
        case `PUT ${API_PREFIX}/wallet/bot/whitelist`: {
          const b = this.parse(WhitelistBody, await this.readJson(req));
          return this.json(res, 200, await h.whitelistSet(b.address, b.password));
        }
        case `POST ${API_PREFIX}/wallet/bot/whitelist/cancel`:
          return this.json(res, 200, await h.whitelistCancel());
        case `POST ${API_PREFIX}/wallet/bot/withdraw`: {
          const b = this.parse(WithdrawBody, await this.readJson(req));
          return this.json(res, 200, await h.withdraw(b.amountSol, b.password));
        }
        case `POST ${API_PREFIX}/wallet/bot/test-swap`:
          return this.json(res, 200, await h.testSwap(this.parse(PasswordBody, await this.readJson(req)).password));
        case `POST ${API_PREFIX}/bot/mode`: {
          const b = this.parse(ModeBody, await this.readJson(req));
          return this.json(res, 200, await h.setMode(b.mode, b.password, b.acknowledge ?? false));
        }
        case `POST ${API_PREFIX}/bot/emergency`:
          return this.json(res, 200, await h.emergency(this.parse(EmergencyBody, await this.readJson(req)).sellAll));
        default: {
          const sell = /^POST \/api\/v1\/bot\/positions\/(\d{1,10})\/sell$/.exec(route);
          if (sell) return this.json(res, 200, await h.sellPosition(Number(sell[1])));
          const token = /^GET \/api\/v1\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,48})(\/chart)?$/.exec(route);
          if (token) {
            if (!token[2]) return this.json(res, 200, await h.tokenDetail(token[1]!));
            const tf = ChartTfSchema.safeParse(url.searchParams.get('tf') ?? '1');
            if (!tf.success) throw new HttpError(400, 'BAD_REQUEST', 'Ungültiger Zeitrahmen');
            return this.json(res, 200, await h.tokenChart(token[1]!, tf.data));
          }
          throw new HttpError(404, 'NOT_FOUND', 'Unbekannter Endpunkt');
        }
      }
    } catch (err) {
      const e =
        err instanceof HttpError
          ? err
          : mapDomainError(err) ?? new HttpError(500, 'INTERNAL', 'Interner Fehler');
      if (e.status === 500) this.opts.logger.error('api error', { err });
      else if (e.status >= 502) this.opts.logger.warn('api upstream error', { err });
      this.json(res, e.status, { error: { code: e.code, message: e.message } });
    }
  }

  private parse<T>(schema: z.ZodType<T>, body: unknown): T {
    const r = schema.safeParse(body);
    if (!r.success) throw new HttpError(400, 'BAD_REQUEST', 'Ungültige Anfrage');
    return r.data;
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private readJson(req: IncomingMessage): Promise<unknown> {
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return Promise.reject(new HttpError(400, 'BAD_REQUEST', 'Nur JSON erlaubt'));
    }
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Anfrage zu groß'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HttpError(400, 'BAD_REQUEST', 'Ungültiges JSON'));
        }
      });
      req.on('error', reject);
    });
  }
}

function limitParam(url: URL, max: number): number {
  const n = Number(url.searchParams.get('limit') ?? 100);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : 100;
}

function mapDomainError(err: unknown): HttpError | null {
  const code = (err as { code?: string } | null)?.code;
  switch (code) {
    case 'SECRET_REJECTED':
      if (err instanceof Error && err.name === 'VaultError') return new HttpError(400, 'SECRET_REJECTED', err.message);
      return new HttpError(
        400,
        'SECRET_REJECTED',
        'Das sieht nach einer Seed Phrase oder einem Private Key aus. Bitte NUR die öffentliche Adresse eingeben – die Eingabe wurde verworfen und nicht gespeichert.',
      );
    case 'INVALID_ADDRESS':
      return new HttpError(400, 'INVALID_ADDRESS', 'Keine gültige Solana-Adresse.');
    case 'NO_MAIN_WALLET':
      return new HttpError(404, 'NO_MAIN_WALLET', 'Keine Hauptwallet hinterlegt');
    case 'NOT_FOUND':
      return new HttpError(404, 'NOT_FOUND', (err as Error).message);
    case 'BAD_REQUEST':
      return new HttpError(400, 'BAD_REQUEST', (err as Error).message);
    case 'WRONG_PASSWORD':
      return new HttpError(403, 'WRONG_PASSWORD', (err as Error).message);
    case 'RATE_LIMITED':
      return new HttpError(429, 'RATE_LIMITED', (err as Error).message);
    case 'LOCKED':
      return new HttpError(409, 'LOCKED', (err as Error).message);
    case 'NO_WALLET':
      return new HttpError(404, 'NOT_FOUND', (err as Error).message);
    case 'EXISTS':
      return new HttpError(409, 'CONFLICT', (err as Error).message);
    default:
      if (err instanceof Error && err.name === 'AllEndpointsFailedError') {
        return new HttpError(502, 'UPSTREAM_ERROR', 'Kein RPC-Endpunkt erreichbar');
      }
      if (err instanceof Error && err.name === 'UpstreamError') {
        return new HttpError(502, 'UPSTREAM_ERROR', 'Externer Dienst nicht erreichbar');
      }
      if (err instanceof Error && err.name === 'LiveExecutionError') {
        return new HttpError(502, 'UPSTREAM_ERROR', err.message);
      }
      return null;
  }
}
