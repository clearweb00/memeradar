/**
 * Client for the local core API. Connection data (URL + session token) comes
 * from the main process via the preload bridge.
 */
import { useEffect, useRef, useState } from 'react';
import {
  API_PREFIX,
  StreamEventSchema,
  WS_AUTH_PREFIX,
  WS_PROTOCOL,
  type ApiError,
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
  type HistoryRange,
  type Settings,
  type WalletHistory,
  type WalletOverview,
} from '@memeradar/shared';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let connPromise: ReturnType<typeof window.memeradar.getConnection> | null = null;
const connection = () => (connPromise ??= window.memeradar.getConnection());

async function call<T>(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<T> {
  const c = await connection();
  const res = await fetch(`${c.baseUrl}${API_PREFIX}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${c.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as unknown;
  if (!res.ok) {
    const e = (json as ApiError).error;
    throw new ApiRequestError(res.status, e?.code ?? 'INTERNAL', e?.message ?? `HTTP ${res.status}`);
  }
  return json as T;
}

export const api = {
  health: () => call<Health>('GET', '/health'),
  settings: () => call<Settings>('GET', '/settings'),
  setMainWallet: (address: string) => call<Settings>('PUT', '/settings/main-wallet', { address }),
  mainWallet: (refresh = false) => call<WalletOverview>('GET', `/wallets/main${refresh ? '?refresh=1' : ''}`),
  mainWalletHistory: (range: HistoryRange) => call<WalletHistory>('GET', `/wallets/main/history?range=${range}`),
  botStatus: () => call<BotStatus>('GET', '/bot/status'),
  botCommand: (command: 'start' | 'pause' | 'stop') => call<BotStatus>('POST', '/bot/command', { command }),
  candidates: (limit = 200) => call<Candidate[]>('GET', `/bot/candidates?limit=${limit}`),
  positions: (limit = 200) => call<Position[]>('GET', `/bot/positions?limit=${limit}`),
  trades: (limit = 100) => call<TradeEvent[]>('GET', `/bot/trades?limit=${limit}`),
  sellPosition: (id: number) => call<Position>('POST', `/bot/positions/${id}/sell`, {}),
  tokenDetail: (mint: string) => call<TokenDetail>('GET', `/tokens/${mint}`),
  tokenChart: (mint: string, tf: ChartTf) => call<ChartData>('GET', `/tokens/${mint}/chart?tf=${tf}`),
  events: (limit = 200) => call<FeedEvent[]>('GET', `/events?limit=${limit}`),
  notificationSettings: () => call<NotificationSettings>('GET', '/settings/notifications'),
  setNotificationSettings: (s: NotificationSettings) => call<NotificationSettings>('PUT', '/settings/notifications', s),
  testNotifications: () => call<{ toast: boolean; telegram: string }>('POST', '/notifications/test', {}),
  botWallet: () => call<BotWalletStatus>('GET', '/wallet/bot'),
  botWalletCreate: (password: string) => call<{ address: string; backupSecret: string }>('POST', '/wallet/bot/create', { password }),
  botWalletImport: (secret: string, password: string) => call<{ address: string }>('POST', '/wallet/bot/import', { secret, password }),
  botWalletUnlock: (password: string) => call<BotWalletStatus>('POST', '/wallet/bot/unlock', { password }),
  botWalletLock: () => call<BotWalletStatus>('POST', '/wallet/bot/lock', {}),
  botWalletExport: (password: string) => call<{ backupSecret: string }>('POST', '/wallet/bot/export', { password }),
  whitelistSet: (address: string, password: string) => call<BotWalletStatus>('PUT', '/wallet/bot/whitelist', { address, password }),
  whitelistCancel: () => call<BotWalletStatus>('POST', '/wallet/bot/whitelist/cancel', {}),
  withdraw: (amountSol: number | 'max', password: string) =>
    call<{ signature: string; amountSol: number; to: string }>('POST', '/wallet/bot/withdraw', { amountSol, password }),
  testSwap: (password: string) => call<{ buySignature: string; sellSignature: string; costSol: number }>('POST', '/wallet/bot/test-swap', { password }),
  setMode: (mode: 'PAPER' | 'LIVE', password?: string, acknowledge?: boolean) => call<BotStatus>('POST', '/bot/mode', { mode, password, acknowledge }),
  emergency: (sellAll: boolean) => call<BotStatus>('POST', '/bot/emergency', { sellAll }),
};

const upsert = <T extends { id: number }>(list: T[], item: T, cap: number): T[] => {
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) {
    const copy = list.slice();
    copy[i] = item;
    return copy;
  }
  return [item, ...list].slice(0, cap);
};

export interface LiveState {
  connected: boolean;
  health: Health | null;
  settings: Settings | null;
  mainWallet: WalletOverview | null;
  bot: BotStatus | null;
  candidates: Candidate[];
  positions: Position[];
  trades: TradeEvent[];
  events: FeedEvent[];
}

/** Subscribes to the core's event stream with automatic reconnect. */
export function useLiveState(): [LiveState, (patch: Partial<LiveState>) => void] {
  const [state, setState] = useState<LiveState>({
    connected: false,
    health: null,
    settings: null,
    mainWallet: null,
    bot: null,
    candidates: [],
    positions: [],
    trades: [],
    events: [],
  });
  const patch = (p: Partial<LiveState>) => setState((s) => ({ ...s, ...p }));
  const stopped = useRef(false);

  useEffect(() => {
    stopped.current = false;
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const loadInitial = async () => {
      try {
        const [settings, health, bot, candidates, positions, trades, events] = await Promise.all([
          api.settings(),
          api.health(),
          api.botStatus(),
          api.candidates(),
          api.positions(),
          api.trades(),
          api.events(),
        ]);
        patch({ settings, health, bot, candidates, positions, trades, events });
        if (settings.mainWalletAddress) patch({ mainWallet: await api.mainWallet().catch(() => null) });
      } catch {
        /* core not reachable yet; stream reconnect retries */
      }
    };

    const connect = async () => {
      connPromise = null; // port may change after a core restart
      const c = await connection();
      ws = new WebSocket(`${c.wsUrl}${API_PREFIX}/stream`, [WS_PROTOCOL, `${WS_AUTH_PREFIX}${c.token}`]);
      ws.onopen = () => {
        attempt = 0;
        patch({ connected: true });
        void loadInitial();
      };
      ws.onmessage = (m) => {
        const parsed = StreamEventSchema.safeParse(JSON.parse(String(m.data)));
        if (!parsed.success) return;
        const ev = parsed.data;
        if (ev.type === 'hello') patch({ health: ev.data });
        else if (ev.type === 'wallet.main') patch({ mainWallet: ev.data });
        else if (ev.type === 'settings') patch({ settings: ev.data });
        else if (ev.type === 'bot.status') {
          const bot = ev.data;
          setState((s) => ({ ...s, bot, health: s.health ? { ...s.health, state: bot.state, mode: bot.mode } : s.health }));
        } else if (ev.type === 'candidate') {
          const c = ev.data;
          setState((s) => ({ ...s, candidates: upsert(s.candidates, c, 300) }));
        } else if (ev.type === 'position') {
          const p = ev.data;
          setState((s) => ({ ...s, positions: upsert(s.positions, p, 300) }));
        } else if (ev.type === 'trade') {
          const t = ev.data;
          setState((s) => ({ ...s, trades: upsert(s.trades, t, 300) }));
        } else if (ev.type === 'event') {
          const e = ev.data;
          setState((s) => ({ ...s, events: upsert(s.events, e, 500) }));
        }
      };
      ws.onclose = () => {
        patch({ connected: false });
        if (stopped.current) return;
        attempt++;
        timer = setTimeout(() => void connect(), Math.min(10_000, 500 * 2 ** attempt));
      };
    };
    void connect();
    return () => {
      stopped.current = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, []);

  return [state, patch];
}
