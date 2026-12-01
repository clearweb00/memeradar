/**
 * HTTP helper for upstream APIs: timeout, rate limiter, retry with backoff on
 * 429/5xx/network errors, server-guided backoff (Retry-After, x-ratelimit-reset)
 * and zod validation of the response body.
 */
import type { z } from 'zod';
import { backoffDelay, sleep } from './backoff.js';
import { Priority, type RateLimiter } from './rateLimiter.js';

export type FetchFn = typeof fetch;

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly upstream: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export interface RequestOptions<T> {
  upstream: string;
  url: string;
  schema?: z.ZodType<T>;
  init?: RequestInit;
  limiter?: RateLimiter;
  priority?: Priority;
  timeoutMs?: number;
  retries?: number;
  responseType?: 'json' | 'text';
  fetchFn?: FetchFn;
  signal?: AbortSignal;
}

/** Parses `Retry-After` (seconds or HTTP date) or `x-ratelimit-reset` (unix seconds). */
export function serverBackoffUntil(headers: Headers, nowMs = Date.now()): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) return nowMs + secs * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return date;
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const n = Number(reset);
    // Values below 1e10 are unix seconds (Jupiter), larger values are ms.
    if (Number.isFinite(n) && n > 0) return n < 1e10 ? n * 1000 : n;
  }
  return null;
}

export async function request<T = unknown>(opts: RequestOptions<T>): Promise<T> {
  const fetchFn = opts.fetchFn ?? fetch;
  const retries = opts.retries ?? 2;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(backoffDelay(attempt - 1), opts.signal);
    if (opts.limiter) await opts.limiter.acquire(opts.priority ?? Priority.Background, opts.signal);

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetchFn(opts.url, { ...opts.init, signal });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      lastError = new UpstreamError(`${opts.upstream}: network error`, opts.upstream, null, true);
      (lastError as Error).cause = err;
      continue;
    }

    if (res.status === 429 || res.status >= 500) {
      const until = serverBackoffUntil(res.headers);
      if (until !== null && opts.limiter) opts.limiter.pauseUntil(until);
      lastError = new UpstreamError(`${opts.upstream}: HTTP ${res.status}`, opts.upstream, res.status, true);
      await res.body?.cancel().catch(() => {});
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new UpstreamError(`${opts.upstream}: HTTP ${res.status}`, opts.upstream, res.status, false);
    }

    const body: unknown = opts.responseType === 'text' ? await res.text() : await res.json();
    if (!opts.schema) return body as T;
    const parsed = opts.schema.safeParse(body);
    if (!parsed.success) {
      throw new UpstreamError(
        `${opts.upstream}: unexpected response shape (${parsed.error.issues[0]?.path.join('.') ?? '?'})`,
        opts.upstream,
        res.status,
        false,
      );
    }
    return parsed.data;
  }
  throw lastError ?? new UpstreamError(`${opts.upstream}: failed`, opts.upstream, null, true);
}
