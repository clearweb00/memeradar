/**
 * Contract of the local core API (HTTP + WebSocket on 127.0.0.1).
 * Both core and UI validate against these schemas.
 */
import { z } from 'zod';

export const API_VERSION = 'v1';
export const API_PREFIX = `/api/${API_VERSION}`;
/** WebSocket sub-protocol; the auth token travels as a second sub-protocol `auth.<token>`. */
export const WS_PROTOCOL = 'memeradar.v1';
export const WS_AUTH_PREFIX = 'auth.';

export const BotModeSchema = z.enum(['PAPER', 'LIVE']);
export type BotMode = z.infer<typeof BotModeSchema>;

export const BotStateSchema = z.enum(['stopped', 'running', 'paused']);
export type BotState = z.infer<typeof BotStateSchema>;

export const HealthSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  uptimeS: z.number(),
  mode: BotModeSchema,
  state: BotStateSchema,
});
export type Health = z.infer<typeof HealthSchema>;

export const TokenHoldingSchema = z.object({
  mint: z.string(),
  symbol: z.string().nullable(),
  name: z.string().nullable(),
  /** Raw integer amount as decimal string (no precision loss). */
  amountRaw: z.string(),
  decimals: z.number().int(),
  uiAmount: z.number(),
  tokenProgram: z.enum(['spl-token', 'token-2022']),
  usdPrice: z.number().nullable(),
  usdValue: z.number().nullable(),
  eurValue: z.number().nullable(),
  verified: z.boolean().nullable(),
});
export type TokenHolding = z.infer<typeof TokenHoldingSchema>;

export const WalletOverviewSchema = z.object({
  address: z.string(),
  sol: z.object({
    lamports: z.string(),
    ui: z.number(),
    usdValue: z.number().nullable(),
    eurValue: z.number().nullable(),
  }),
  tokens: z.array(TokenHoldingSchema),
  totals: z.object({ usd: z.number().nullable(), eur: z.number().nullable() }),
  prices: z.object({
    solUsd: z.number().nullable(),
    /** ECB reference rate: 1 EUR = usdPerEur USD. */
    usdPerEur: z.number().nullable(),
    fxDate: z.string().nullable(),
  }),
  rpcEndpoint: z.string(),
  updatedAt: z.string(),
  warnings: z.array(z.string()),
});
export type WalletOverview = z.infer<typeof WalletOverviewSchema>;

export const SecretNameSchema = z.enum([
  'rpcPrimaryUrl',
  'rpcSecondaryUrl',
  'jupiterApiKey',
  'pumpPortalApiKey',
]);
export type SecretName = z.infer<typeof SecretNameSchema>;

export const SecretsStatusSchema = z.record(SecretNameSchema, z.boolean());
export type SecretsStatus = z.infer<typeof SecretsStatusSchema>;

export const SettingsSchema = z.object({
  mainWalletAddress: z.string().nullable(),
  secrets: SecretsStatusSchema,
  usingPublicRpc: z.boolean(),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const SetMainWalletRequestSchema = z.object({ address: z.string().max(2000) });

export const ApiErrorCodeSchema = z.enum([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'SECRET_REJECTED',
  'INVALID_ADDRESS',
  'NO_MAIN_WALLET',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'INTERNAL',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({ code: ApiErrorCodeSchema, message: z.string() }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const StreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), data: HealthSchema }),
  z.object({ type: z.literal('wallet.main'), data: WalletOverviewSchema }),
  z.object({ type: z.literal('settings'), data: SettingsSchema }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;
