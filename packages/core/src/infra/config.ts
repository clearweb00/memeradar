/**
 * Core configuration (non-secret). Secrets (RPC URLs with keys, API keys) are
 * held separately in `SecretsHolder` and never written to disk by the core.
 */
import { z } from 'zod';

export const PUBLIC_MAINNET_RPC = 'https://api.mainnet-beta.solana.com';

export const CoreConfigSchema = z.object({
  dataDir: z.string().min(1),
  api: z
    .object({
      // Fixed to loopback. Exposing the API to a network is not configurable on purpose.
      host: z.literal('127.0.0.1').default('127.0.0.1'),
      port: z.number().int().min(0).max(65535).default(0),
      /** Extra allowed Origin headers (dev server). Requests without Origin are allowed. */
      allowedOrigins: z.array(z.string()).default([]),
    })
    .prefault({}),
  log: z
    .object({
      level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
      toFile: z.boolean().default(true),
    })
    .prefault({}),
  wallet: z
    .object({
      refreshIntervalMs: z.number().int().min(10_000).default(60_000),
      minManualRefreshMs: z.number().int().min(1_000).default(10_000),
    })
    .prefault({}),
  endpoints: z
    .object({
      jupiterBaseUrl: z.url().default('https://api.jup.ag'),
      ecbDailyUrl: z.url().default('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml'),
      publicRpcUrl: z.url().default(PUBLIC_MAINNET_RPC),
    })
    .prefault({}),
});

export type CoreConfig = z.infer<typeof CoreConfigSchema>;
export type CoreConfigInput = z.input<typeof CoreConfigSchema>;

export function parseConfig(input: CoreConfigInput): CoreConfig {
  return CoreConfigSchema.parse(input);
}
