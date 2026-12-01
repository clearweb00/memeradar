/**
 * Structured JSON logger with secret redaction.
 *
 * Every log record passes through `redact()` before it is written anywhere.
 * Redaction is key-based (e.g. `apiKey`, `secret`, `privateKey`) AND
 * value-based (URLs with api-key query params, base58 strings that look like
 * 64-byte private keys, long word sequences that look like seed phrases).
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const REDACTED = '[REDACTED]';

const SECRET_KEY_PATTERN =
  /(secret|private|passw|passphrase|mnemonic|seed|api[-_]?key|apikey|authorization|cookie|keypair|^signer$|(access|auth|api|bearer|refresh|session)[-_]?token|^token$)/i;
const URL_SECRET_PARAM = /([?&](?:api[-_]?key|apikey|key|token|access[-_]?token|auth)=)[^&#\s"']+/gi;
// Some RPC providers put the key into the URL path (https://host/<long-key>/).
const URL_SECRET_PATH = /(https?:\/\/[^/\s"']+(?:\/[^/\s"'?#]*)*?\/)[A-Za-z0-9_-]{20,}(?=[/?#\s"']|$)/g;
// 64-byte keys encode to 86-88 base58 chars; signatures are 87-88 chars too, but
// those are public. We only redact standalone 80-100 char base58 runs that are
// NOT tagged as signatures by key name (see redactValue).
const LONG_BASE58 = /\b[1-9A-HJ-NP-Za-km-z]{80,100}\b/g;
const JSON_BYTE_ARRAY = /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g;
const SEED_LIKE = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g;
const PUBLIC_LONG_KEYS = /^(signature|sig|txSignature|signatures)$/i;

function redactString(value: string, allowLongBase58: boolean): string {
  let out = value.replace(URL_SECRET_PARAM, `$1${REDACTED}`);
  out = out.replace(URL_SECRET_PATH, `$1${REDACTED}`);
  out = out.replace(JSON_BYTE_ARRAY, REDACTED);
  out = out.replace(SEED_LIKE, REDACTED);
  if (!allowLongBase58) out = out.replace(LONG_BASE58, REDACTED);
  return out;
}

/** Deep-copies `value` with all secret-looking content replaced. */
export function redact(value: unknown, keyHint = '', depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return '[DEPTH]';
  if (keyHint && SECRET_KEY_PATTERN.test(keyHint)) return value == null ? value : REDACTED;
  if (typeof value === 'string') return redactString(value, PUBLIC_LONG_KEYS.test(keyHint));
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (value instanceof Uint8Array) return `[${value.length} bytes]`;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, false),
      ...(value.cause !== undefined ? { cause: redact(value.cause, '', depth + 1, seen) } : {}),
    };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, keyHint, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = redact(v, k, depth + 1, seen);
  return out;
}

export interface LogSink {
  write(line: string): void;
}

export class FileSink implements LogSink {
  constructor(
    private readonly path: string,
    private readonly maxBytes = 10 * 1024 * 1024,
    private readonly keepFiles = 3,
  ) {
    mkdirSync(dirname(path), { recursive: true });
  }
  write(line: string): void {
    try {
      if ((statSync(this.path, { throwIfNoEntry: false })?.size ?? 0) > this.maxBytes) this.rotate();
      appendFileSync(this.path, line + '\n', { mode: 0o600 });
    } catch {
      // Logging must never crash the bot.
    }
  }
  private rotate(): void {
    for (let i = this.keepFiles - 1; i >= 1; i--) {
      try {
        renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`);
      } catch {
        /* file may not exist */
      }
    }
    try {
      renameSync(this.path, `${this.path}.1`);
    } catch {
      /* ignore */
    }
  }
}

export const consoleSink: LogSink = { write: (line) => process.stdout.write(line + '\n') };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export function createLogger(opts: {
  level?: LogLevel;
  sinks?: LogSink[];
  bindings?: Record<string, unknown>;
  now?: () => Date;
}): Logger {
  const level = opts.level ?? 'info';
  const sinks = opts.sinks ?? [consoleSink];
  const bindings = opts.bindings ?? {};
  const now = opts.now ?? (() => new Date());
  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVEL_ORDER[lvl] < LEVEL_ORDER[level]) return;
    const record = redact({ ts: now().toISOString(), level: lvl, msg, ...bindings, ...fields }) as object;
    const line = JSON.stringify(record);
    for (const s of sinks) s.write(line);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (b) => createLogger({ level, sinks, bindings: { ...bindings, ...b }, now }),
  };
}

/** Logger that discards everything (tests). */
export const nullLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => nullLogger,
};
