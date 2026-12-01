/**
 * Solana RPC with failover across several endpoints.
 *
 * Built on @solana/kit: each endpoint gets kit's default HTTP transport, and
 * a failover transport tries them in order of health. Network errors, HTTP
 * 429/5xx and "node is behind"/rate-limit JSON-RPC errors trip a per-endpoint
 * circuit breaker; deterministic JSON-RPC errors (bad params) are returned as-is.
 *
 * Endpoint URLs may contain API keys, so only the host is ever exposed (label).
 */
import { createDefaultRpcTransport, createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit';
import type { Logger } from '../infra/logger.js';

export interface RpcEndpoint {
  /** Full URL incl. key. Never log this. */
  url: string;
  /** Safe display name, e.g. "helius (mainnet.helius-rpc.com)". */
  label: string;
}

export function endpointLabel(name: string, url: string): string {
  try {
    return `${name} (${new URL(url).host})`;
  } catch {
    return name;
  }
}

interface EndpointState {
  ep: RpcEndpoint;
  transport: RpcTransport;
  failures: number;
  openUntil: number;
}

const FAILOVER_JSONRPC_CODES = new Set([-32005, -32007, -32429, 429]);

export class AllEndpointsFailedError extends Error {
  constructor(readonly attempts: { label: string; error: string }[]) {
    super(`All RPC endpoints failed: ${attempts.map((a) => `${a.label}: ${a.error}`).join('; ')}`);
    this.name = 'AllEndpointsFailedError';
  }
}

export interface RpcPoolOptions {
  logger: Logger;
  failureThreshold?: number;
  openMs?: number;
  now?: () => number;
}

export class RpcPool {
  private states: EndpointState[] = [];
  private readonly failureThreshold: number;
  private readonly openMs: number;
  private readonly now: () => number;
  private readonly logger: Logger;
  /** Label of the endpoint that served the last successful request. */
  lastUsed = '';

  readonly rpc;

  constructor(endpoints: RpcEndpoint[], opts: RpcPoolOptions) {
    this.logger = opts.logger;
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.openMs = opts.openMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.setEndpoints(endpoints);
    const transport: RpcTransport = (config) => this.send(config);
    this.rpc = createSolanaRpcFromTransport(transport);
  }

  setEndpoints(endpoints: RpcEndpoint[]): void {
    if (endpoints.length === 0) throw new Error('RpcPool needs at least one endpoint');
    this.states = endpoints.map((ep) => ({
      ep,
      transport: createDefaultRpcTransport({ url: ep.url as `https://${string}` }),
      failures: 0,
      openUntil: 0,
    }));
  }

  get labels(): string[] {
    return this.states.map((s) => s.ep.label);
  }

  private async send<T>(config: Parameters<RpcTransport>[0]): Promise<T> {
    const t = this.now();
    // Healthy endpoints first (in configured order), then open ones as last resort.
    const ordered = [...this.states.filter((s) => s.openUntil <= t), ...this.states.filter((s) => s.openUntil > t)];
    const attempts: { label: string; error: string }[] = [];
    for (const s of ordered) {
      try {
        const response = (await s.transport(config)) as { error?: { code?: number; message?: string } };
        if (response && typeof response === 'object' && response.error && FAILOVER_JSONRPC_CODES.has(Number(response.error.code))) {
          throw new Error(`JSON-RPC ${response.error.code}`);
        }
        s.failures = 0;
        s.openUntil = 0;
        this.lastUsed = s.ep.label;
        return response as T;
      } catch (err) {
        if (config.signal?.aborted) throw err;
        s.failures++;
        const msg = err instanceof Error ? err.message : String(err);
        attempts.push({ label: s.ep.label, error: msg.slice(0, 200) });
        if (s.failures >= this.failureThreshold) {
          s.openUntil = this.now() + this.openMs;
          this.logger.warn('rpc endpoint circuit open', { endpoint: s.ep.label, failures: s.failures });
        }
      }
    }
    throw new AllEndpointsFailedError(attempts);
  }
}
