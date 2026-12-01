/**
 * Notifications: native desktop toasts (via the Electron host) and optional
 * Telegram push. The Telegram bot token is a secret (never logged; the URL
 * that contains it is never part of an error message), the chat id is a
 * normal setting. Messages contain no wallet addresses and no secrets.
 */
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationSettingsSchema,
  type FeedEvent,
  type NotificationSettings,
} from '@memeradar/shared';
import { request, type FetchFn } from '../infra/http.js';
import type { Logger } from '../infra/logger.js';
import { RateLimiter } from '../infra/rateLimiter.js';
import type { SecretsHolder } from '../infra/secrets.js';
import type { Db } from '../store/db.js';
import type { SettingsRepo } from '../store/repos.js';

export type NotifyKind = 'buy' | 'sell' | 'halt' | 'error';

export interface AppNotification {
  kind: NotifyKind;
  title: string;
  body: string;
  mint?: string | null;
}

const SETTING_KEY = 'notifications';
const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;

export class SettingsValidationError extends Error {
  readonly code = 'BAD_REQUEST';
}

export class Notifier {
  private readonly telegramLimiter = new RateLimiter('telegram', 20, 60_000);
  private hostToast: ((n: AppNotification) => void) | null = null;

  constructor(
    private readonly deps: {
      settings: SettingsRepo;
      secrets: SecretsHolder;
      logger: Logger;
      fetchFn?: FetchFn;
      telegramBaseUrl?: string;
    },
  ) {}

  /** The Electron host registers itself here to show native toasts. */
  setHostToast(fn: ((n: AppNotification) => void) | null): void {
    this.hostToast = fn;
  }

  get settings(): NotificationSettings {
    const stored = this.deps.settings.get<unknown>(SETTING_KEY);
    const parsed = NotificationSettingsSchema.safeParse(stored);
    return parsed.success ? parsed.data : DEFAULT_NOTIFICATION_SETTINGS;
  }

  setSettings(input: unknown): NotificationSettings {
    const parsed = NotificationSettingsSchema.safeParse(input);
    if (!parsed.success) throw new SettingsValidationError('Ungültige Benachrichtigungs-Einstellungen');
    const chat = parsed.data.telegram.chatId.trim();
    if (chat && !CHAT_ID.test(chat)) throw new SettingsValidationError('Ungültige Telegram-Chat-ID (Zahl oder @kanalname)');
    const value = { ...parsed.data, telegram: { ...parsed.data.telegram, chatId: chat } };
    this.deps.settings.set(SETTING_KEY, value);
    return value;
  }

  notify(n: AppNotification): void {
    const s = this.settings;
    if (s.toast[n.kind] && this.hostToast) {
      try {
        this.hostToast(n);
      } catch (err) {
        this.deps.logger.warn('toast failed', { err });
      }
    }
    if (s.telegram.enabled && s.telegram[n.kind]) void this.sendTelegram(`${n.title}\n${n.body}`).catch(() => {});
  }

  /** Sends a test message on all enabled channels. */
  async test(): Promise<{ toast: boolean; telegram: string }> {
    const n: AppNotification = { kind: 'buy', title: '🛰️ MemeRadar-Test', body: 'Benachrichtigungen funktionieren. gm! 🐸' };
    let toast = false;
    if (this.hostToast) {
      this.hostToast(n);
      toast = true;
    }
    const s = this.settings;
    let telegram = 'deaktiviert';
    if (s.telegram.enabled) {
      try {
        await this.sendTelegram(`${n.title}\n${n.body}`);
        telegram = 'gesendet';
      } catch (err) {
        telegram = `Fehler: ${(err as Error).message}`;
      }
    }
    return { toast, telegram };
  }

  private async sendTelegram(text: string): Promise<void> {
    const token = this.deps.secrets.get('telegramBotToken');
    const chatId = this.settings.telegram.chatId;
    if (!token || !chatId) throw new Error('Telegram-Bot-Token oder Chat-ID fehlt');
    try {
      await request({
        upstream: 'telegram',
        url: `${this.deps.telegramBaseUrl ?? 'https://api.telegram.org'}/bot${token}/sendMessage`,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 3500), disable_web_page_preview: true }),
        },
        limiter: this.telegramLimiter,
        retries: 2,
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
      });
    } catch (err) {
      // UpstreamError messages never contain the URL (and thus never the token).
      this.deps.logger.warn('telegram send failed', { status: (err as { status?: number }).status ?? null });
      throw new Error(`Telegram: ${(err as { status?: number }).status ?? 'Netzwerkfehler'}`);
    }
  }
}

/** Persistent activity log for the Live-Feed (events table). */
export class EventLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  add(e: { level: FeedEvent['level']; type: string; message: string; mint?: string | null; strategyId?: string | null }): FeedEvent {
    const ts = new Date(this.now()).toISOString();
    const r = this.db.raw
      .prepare('INSERT INTO events (ts, level, type, message, data, mint, strategy_id) VALUES (?, ?, ?, ?, NULL, ?, ?)')
      .run(ts, e.level, e.type, e.message, e.mint ?? null, e.strategyId ?? null);
    return { id: Number(r.lastInsertRowid), ts, level: e.level, type: e.type, message: e.message, mint: e.mint ?? null, strategyId: e.strategyId ?? null };
  }

  recent(limit: number): FeedEvent[] {
    return (
      this.db.raw
        .prepare('SELECT id, ts, level, type, message, mint, strategy_id FROM events ORDER BY id DESC LIMIT ?')
        .all(limit) as { id: number; ts: string; level: FeedEvent['level']; type: string; message: string; mint: string | null; strategy_id: string | null }[]
    ).map((r) => ({ id: r.id, ts: r.ts, level: r.level, type: r.type, message: r.message, mint: r.mint, strategyId: r.strategy_id }));
  }
}
