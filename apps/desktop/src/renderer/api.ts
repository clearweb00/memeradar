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
  type Health,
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

async function call<T>(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<T> {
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
};

export interface LiveState {
  connected: boolean;
  health: Health | null;
  settings: Settings | null;
  mainWallet: WalletOverview | null;
}

/** Subscribes to the core's event stream with automatic reconnect. */
export function useLiveState(): [LiveState, (patch: Partial<LiveState>) => void] {
  const [state, setState] = useState<LiveState>({ connected: false, health: null, settings: null, mainWallet: null });
  const patch = (p: Partial<LiveState>) => setState((s) => ({ ...s, ...p }));
  const stopped = useRef(false);

  useEffect(() => {
    stopped.current = false;
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const loadInitial = async () => {
      try {
        const [settings, health] = await Promise.all([api.settings(), api.health()]);
        patch({ settings, health });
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
