/**
 * Sliding-window rate limiter with priorities.
 *
 * One instance per upstream budget (e.g. "Jupiter main bucket": 60 req/min on
 * the Free plan, counted per organisation). Waiting requests are served by
 * priority first (exits before buys before quotes before background), FIFO
 * within a priority. The limiter also honours server feedback
 * (`x-ratelimit-reset`, `Retry-After`) via `pauseUntil()`.
 */

export enum Priority {
  Exit = 0,
  Buy = 1,
  Quote = 2,
  Background = 3,
}

interface Waiter {
  priority: Priority;
  seq: number;
  resolve: () => void;
  reject: (err: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

export class RateLimiter {
  private readonly stamps: number[] = [];
  private readonly queue: Waiter[] = [];
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pausedUntil = 0;

  constructor(
    readonly name: string,
    private maxRequests: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (maxRequests < 1 || windowMs < 1) throw new Error('RateLimiter: invalid limits');
  }

  /** Changes the budget at runtime (e.g. after an API key was added). */
  setLimit(maxRequests: number): void {
    this.maxRequests = Math.max(1, maxRequests);
    this.drain();
  }

  /** Server told us to back off until `untilMs` (epoch ms). */
  pauseUntil(untilMs: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, untilMs);
    this.drain();
  }

  get pending(): number {
    return this.queue.length;
  }

  acquire(priority: Priority = Priority.Background, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { priority, seq: this.seq++, resolve, reject, signal, onAbort: undefined };
      if (signal) {
        waiter.onAbort = () => {
          const i = this.queue.indexOf(waiter);
          if (i >= 0) this.queue.splice(i, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.drain();
    });
  }

  private drain(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const t = this.now();
    while (this.stamps.length > 0 && (this.stamps[0] ?? 0) <= t - this.windowMs) this.stamps.shift();
    while (this.queue.length > 0 && t >= this.pausedUntil && this.stamps.length < this.maxRequests) {
      const w = this.queue.shift()!;
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      this.stamps.push(t);
      w.resolve();
    }
    if (this.queue.length > 0) {
      const nextSlot = this.stamps.length >= this.maxRequests ? (this.stamps[0] ?? t) + this.windowMs : t;
      const wait = Math.max(nextSlot, this.pausedUntil) - t;
      this.timer = setTimeout(() => this.drain(), Math.max(1, wait));
    }
  }
}
