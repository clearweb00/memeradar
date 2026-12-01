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
  /** Price change over 24 h in percent (Jupiter), null if unknown. */
  change24hPct: z.number().nullable(),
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
    change24hPct: z.number().nullable(),
  }),
  tokens: z.array(TokenHoldingSchema),
  totals: z.object({ usd: z.number().nullable(), eur: z.number().nullable() }),
  /** Value change over 24 h at CURRENT holdings (price effect only, no deposits/withdrawals). */
  change24h: z.object({ usd: z.number().nullable(), pct: z.number().nullable() }),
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

export const HistoryRangeSchema = z.enum(['24h', '7d', '30d', 'all']);
export type HistoryRange = z.infer<typeof HistoryRangeSchema>;

export const WalletHistoryPointSchema = z.object({
  /** Unix time in seconds (chart libraries expect seconds). */
  t: z.number().int(),
  usd: z.number(),
  eur: z.number().nullable(),
  sol: z.number(),
});
export type WalletHistoryPoint = z.infer<typeof WalletHistoryPointSchema>;

export const WalletHistorySchema = z.object({
  address: z.string(),
  range: HistoryRangeSchema,
  points: z.array(WalletHistoryPointSchema),
});
export type WalletHistory = z.infer<typeof WalletHistorySchema>;

export const SecretNameSchema = z.enum([
  'rpcPrimaryUrl',
  'rpcSecondaryUrl',
  'jupiterApiKey',
  'pumpPortalApiKey',
  'telegramBotToken',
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
  'WRONG_PASSWORD',
  'LOCKED',
  'CONFLICT',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({ code: ApiErrorCodeSchema, message: z.string() }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

// ---------------------------------------------------------------- bot (M2)

export const UniverseSchema = z.enum(['migrated', 'trending', 'curve']);
export type Universe = z.infer<typeof UniverseSchema>;

export const StrategySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  universe: UniverseSchema,
  startSol: z.number(),
  cashSol: z.number(),
  equitySol: z.number(),
  openPositions: z.number().int(),
  closedTrades: z.number().int(),
  realizedSol: z.number(),
  unrealizedSol: z.number(),
  todaySol: z.number(),
  winRate: z.number().nullable(),
  expectancySol: z.number().nullable(),
  profitFactor: z.number().nullable(),
  halted: z.string().nullable(),
});
export type StrategySummary = z.infer<typeof StrategySummarySchema>;

export const SourceStatusSchema = z.object({ ok: z.boolean(), detail: z.string() });

export const BotStatusSchema = z.object({
  state: BotStateSchema,
  mode: BotModeSchema,
  startedAt: z.string().nullable(),
  sources: z.record(z.string(), SourceStatusSchema),
  strategies: z.array(StrategySummarySchema),
  observing: z.number().int(),
  counters: z.object({ seen: z.number().int(), rejected: z.number().int(), bought: z.number().int(), expired: z.number().int() }),
  solUsd: z.number().nullable(),
});
export type BotStatus = z.infer<typeof BotStatusSchema>;

export const FilterResultSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(['pass', 'fail', 'skip']),
  detail: z.string(),
});
export type FilterResult = z.infer<typeof FilterResultSchema>;

export const ScorePartSchema = z.object({
  id: z.string(),
  label: z.string(),
  weight: z.number(),
  /** Normalised 0..1, null = no data (excluded from the score). */
  value: z.number().nullable(),
  points: z.number(),
});
export type ScorePart = z.infer<typeof ScorePartSchema>;

export const CandidateStatusSchema = z.enum(['observing', 'rejected', 'bought', 'expired']);
export const CandidateSchema = z.object({
  id: z.number().int(),
  mint: z.string(),
  symbol: z.string().nullable(),
  name: z.string().nullable(),
  source: z.string(),
  strategyId: z.string(),
  status: CandidateStatusSchema,
  stage: z.string().nullable(),
  reason: z.string().nullable(),
  score: z.number().nullable(),
  scoreParts: z.array(ScorePartSchema),
  filters: z.array(FilterResultSchema),
  features: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const PositionSchema = z.object({
  id: z.number().int(),
  strategyId: z.string(),
  mint: z.string(),
  symbol: z.string().nullable(),
  mode: BotModeSchema,
  status: z.enum(['open', 'closed']),
  openedAt: z.string(),
  closedAt: z.string().nullable(),
  qty: z.number(),
  qtyOpen: z.number(),
  costSol: z.number(),
  entryPriceSol: z.number(),
  lastPriceSol: z.number().nullable(),
  lastPriceAt: z.string().nullable(),
  highPriceSol: z.number(),
  valueSol: z.number().nullable(),
  realizedSol: z.number(),
  pnlSol: z.number().nullable(),
  pnlPct: z.number().nullable(),
  stopPriceSol: z.number(),
  tp1PriceSol: z.number().nullable(),
  tp1Done: z.boolean(),
  exitReason: z.string().nullable(),
  entryReason: z.string().nullable(),
  score: z.number().nullable(),
});
export type Position = z.infer<typeof PositionSchema>;

export const TradeEventSchema = z.object({
  id: z.number().int(),
  ts: z.string(),
  positionId: z.number().int(),
  strategyId: z.string(),
  mint: z.string(),
  symbol: z.string().nullable(),
  side: z.enum(['buy', 'sell']),
  solAmount: z.number(),
  qty: z.number(),
  priceSol: z.number(),
  feeSol: z.number(),
  reason: z.string(),
  pnlPct: z.number().nullable(),
  source: z.string(),
  mode: BotModeSchema,
});
export type TradeEvent = z.infer<typeof TradeEventSchema>;

export const BotCommandSchema = z.object({ command: z.enum(['start', 'pause', 'stop']) });

// ---------------------------------------------------------------- M3: charts, detail, feed, notifications

export const ChartTfSchema = z.enum(['1', '5', '15']);
export type ChartTf = z.infer<typeof ChartTfSchema>;

export const CandleSchema = z.object({
  /** Bucket start, unix seconds. */
  t: z.number().int(),
  o: z.number(),
  h: z.number(),
  l: z.number(),
  c: z.number(),
  v: z.number().nullable(),
});
export type Candle = z.infer<typeof CandleSchema>;

export const ChartMarkerSchema = z.object({
  t: z.number().int(),
  side: z.enum(['buy', 'sell']),
  priceSol: z.number(),
  label: z.string(),
  strategyId: z.string(),
});

export const ChartDataSchema = z.object({
  mint: z.string(),
  symbol: z.string().nullable(),
  pairAddress: z.string().nullable(),
  tf: ChartTfSchema,
  candles: z.array(CandleSchema),
  /** Where the candles came from (history provider + own snapshots). */
  sources: z.array(z.string()),
  markers: z.array(ChartMarkerSchema),
  levels: z
    .object({ entryPriceSol: z.number(), stopPriceSol: z.number(), tp1PriceSol: z.number().nullable(), strategyId: z.string() })
    .nullable(),
  note: z.string().nullable(),
});
export type ChartData = z.infer<typeof ChartDataSchema>;

export const HolderSchema = z.object({ address: z.string(), owner: z.string().nullable(), pct: z.number(), insider: z.boolean() });

export const TokenDetailSchema = z.object({
  mint: z.string(),
  symbol: z.string().nullable(),
  name: z.string().nullable(),
  pairAddress: z.string().nullable(),
  dexId: z.string().nullable(),
  priceSol: z.number().nullable(),
  priceUsd: z.number().nullable(),
  liquidityUsd: z.number().nullable(),
  mcapUsd: z.number().nullable(),
  candidates: z.array(CandidateSchema),
  positions: z.array(PositionSchema),
  trades: z.array(TradeEventSchema),
  holders: z.array(HolderSchema).nullable(),
  holdersNote: z.string().nullable(),
});
export type TokenDetail = z.infer<typeof TokenDetailSchema>;

export const FeedEventSchema = z.object({
  id: z.number().int(),
  ts: z.string(),
  level: z.enum(['info', 'warn', 'error']),
  type: z.string(),
  message: z.string(),
  mint: z.string().nullable(),
  strategyId: z.string().nullable(),
});
export type FeedEvent = z.infer<typeof FeedEventSchema>;

export const NotificationSettingsSchema = z.object({
  toast: z.object({ buy: z.boolean(), sell: z.boolean(), halt: z.boolean(), error: z.boolean() }),
  telegram: z.object({
    enabled: z.boolean(),
    chatId: z.string().max(64),
    buy: z.boolean(),
    sell: z.boolean(),
    halt: z.boolean(),
    error: z.boolean(),
  }),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  toast: { buy: true, sell: true, halt: true, error: true },
  telegram: { enabled: false, chatId: '', buy: true, sell: true, halt: true, error: true },
};

// ---------------------------------------------------------------- M4: bot wallet & LIVE

export const GateResultSchema = z.object({
  strategyId: z.string(),
  name: z.string(),
  passed: z.boolean(),
  trades: z.number().int(),
  required: z.number().int(),
  expectancySol: z.number().nullable(),
  maxDrawdownSol: z.number(),
  drawdownLimitSol: z.number(),
  reasons: z.array(z.string()),
});
export type GateResult = z.infer<typeof GateResultSchema>;

export const LiveOrderSchema = z.object({
  id: z.number().int(),
  purpose: z.string(),
  side: z.enum(['buy', 'sell']),
  mint: z.string(),
  status: z.string(),
  signature: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
});

export const BotWalletStatusSchema = z.object({
  exists: z.boolean(),
  unlocked: z.boolean(),
  address: z.string().nullable(),
  solBalance: z.number().nullable(),
  whitelist: z.object({ active: z.string().nullable(), pending: z.string().nullable(), activatesAt: z.string().nullable() }),
  mode: BotModeSchema,
  gates: z.array(GateResultSchema),
  liveLimits: z.object({ perTradeSol: z.number(), maxExposureSol: z.number(), testSwapSol: z.number() }),
  liveOpenPositions: z.number().int(),
  orders: z.array(LiveOrderSchema),
});
export type BotWalletStatus = z.infer<typeof BotWalletStatusSchema>;

export const StreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), data: HealthSchema }),
  z.object({ type: z.literal('wallet.main'), data: WalletOverviewSchema }),
  z.object({ type: z.literal('settings'), data: SettingsSchema }),
  z.object({ type: z.literal('bot.status'), data: BotStatusSchema }),
  z.object({ type: z.literal('candidate'), data: CandidateSchema }),
  z.object({ type: z.literal('position'), data: PositionSchema }),
  z.object({ type: z.literal('trade'), data: TradeEventSchema }),
  z.object({ type: z.literal('event'), data: FeedEventSchema }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;
