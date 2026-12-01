/**
 * Composition root of the headless core. No Electron imports here, so the same
 * core runs inside Electron's utilityProcess and as a plain Node process.
 */
import { join } from 'node:path';
import type { Health, Settings } from '@memeradar/shared';
import { ApiServer } from './api/server.js';
import { parseConfig, type CoreConfig, type CoreConfigInput } from './infra/config.js';
import type { FetchFn } from './infra/http.js';
import { consoleSink, createLogger, FileSink, type Logger, type LogSink } from './infra/logger.js';
import { SecretsHolder } from './infra/secrets.js';
import { FxService } from './market/fx.js';
import { JupiterDataClient } from './market/jupiter.js';
import { endpointLabel, RpcPool, type RpcEndpoint } from './solana/rpcPool.js';
import { Db } from './store/db.js';
import { FxRepo, SettingsRepo, TokenMetaRepo, WalletSnapshotRepo, WalletValueHistoryRepo } from './store/repos.js';
import { MainWalletService } from './wallet/mainWalletService.js';
import { BotEngine, type EngineTimings } from './bot/engine.js';
import { PaperExecutor, seededRng } from './bot/paperExecutor.js';
import { PaperStore } from './bot/paperStore.js';
import { DEFAULT_RISK_LIMITS, RiskGuard } from './bot/risk.js';
import { DEFAULT_STRATEGIES, type StrategyConfig } from './bot/strategy.js';
import { sleep } from './infra/backoff.js';
import { PumpPortalFeed } from './feeds/pumpportal.js';
import { DexScreenerClient } from './market/dexscreener.js';
import { RugCheckClient } from './market/rugcheck.js';
import { CandleStore, GeckoTerminalClient } from './market/candles.js';
import { EventLog, Notifier } from './notify/notifier.js';
import { TokenService } from './bot/tokenService.js';
import { BotWalletService, TEST_SWAP_SOL } from './live/botWallet.js';
import { evaluateGate } from './live/gate.js';
import { JupiterTradeClient } from './live/jupiterTrade.js';
import { LiveExecutor } from './live/liveExecutor.js';
import { LiveOrderStore } from './live/orderStore.js';
import { TxInspector } from './live/txInspector.js';
import { FileVaultStorage, KeyVault, type VaultStorage } from './wallet/vault.js';
import { WalletReader } from './wallet/walletReader.js';

export const CORE_VERSION = '0.1.0';

export interface CoreOptions {
  config: CoreConfigInput;
  apiToken: string;
  secrets?: Record<string, unknown>;
  /** Test hooks. */
  fetchFn?: FetchFn;
  logSinks?: LogSink[];
  dbPath?: string;
  strategies?: StrategyConfig[];
  /** Disable the PumpPortal WebSocket (tests). */
  disableFeed?: boolean;
  paper?: { latencyMs?: number; failRate?: number; seed?: number };
  timings?: Partial<EngineTimings>;
  /** Electron passes a DPAPI-wrapping storage; headless uses a file. */
  vaultStorage?: VaultStorage;
}

export interface Core {
  readonly config: CoreConfig;
  readonly logger: Logger;
  readonly secrets: SecretsHolder;
  readonly db: Db;
  readonly mainWallet: MainWalletService;
  readonly rpc: RpcPool;
  readonly engine: BotEngine;
  readonly notifier: Notifier;
  readonly vault: KeyVault;
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
}

export function buildRpcEndpoints(secrets: SecretsHolder, publicRpcUrl: string): { endpoints: RpcEndpoint[]; usingPublic: boolean } {
  const endpoints: RpcEndpoint[] = [];
  const primary = secrets.get('rpcPrimaryUrl');
  const secondary = secrets.get('rpcSecondaryUrl');
  if (primary) endpoints.push({ url: primary, label: endpointLabel('primär', primary) });
  if (secondary) endpoints.push({ url: secondary, label: endpointLabel('sekundär', secondary) });
  const usingPublic = endpoints.length === 0;
  // Public RPC is always the last resort for READS (never used for sending transactions).
  endpoints.push({ url: publicRpcUrl, label: endpointLabel('öffentlich', publicRpcUrl) });
  return { endpoints, usingPublic };
}

export function createCore(opts: CoreOptions): Core {
  const config = parseConfig(opts.config);
  const sinks = opts.logSinks ?? [consoleSink, ...(config.log.toFile ? [new FileSink(join(config.dataDir, 'logs', 'core.log'))] : [])];
  const logger = createLogger({ level: config.log.level, sinks, bindings: { svc: 'core' } });
  const secrets = new SecretsHolder();
  secrets.replaceAll(opts.secrets ?? {});

  const db = new Db(opts.dbPath ?? join(config.dataDir, 'memeradar.sqlite'));
  const settingsRepo = new SettingsRepo(db);
  const startedAt = Date.now();

  let rpcSetup = buildRpcEndpoints(secrets, config.endpoints.publicRpcUrl);
  const rpc = new RpcPool(rpcSetup.endpoints, { logger: logger.child({ mod: 'rpc' }) });
  const jupiter = new JupiterDataClient({
    baseUrl: config.endpoints.jupiterBaseUrl,
    getApiKey: () => secrets.get('jupiterApiKey'),
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
  });
  const fx = new FxService({
    url: config.endpoints.ecbDailyUrl,
    repo: new FxRepo(db),
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
  });
  const reader = new WalletReader({
    rpc,
    jupiter,
    fx,
    tokenMeta: new TokenMetaRepo(db),
    logger: logger.child({ mod: 'wallet' }),
    isPublicRpc: () => rpcSetup.usingPublic,
  });
  const mainWallet = new MainWalletService({
    reader,
    settings: settingsRepo,
    snapshots: new WalletSnapshotRepo(db),
    history: new WalletValueHistoryRepo(db),
    logger: logger.child({ mod: 'main-wallet' }),
    refreshIntervalMs: config.wallet.refreshIntervalMs,
    minManualRefreshMs: config.wallet.minManualRefreshMs,
  });

  // ---------------------------------------------------------------- bot (PAPER)
  const strategies = opts.strategies ?? DEFAULT_STRATEGIES;
  const store = new PaperStore(db);
  const risk = new RiskGuard(DEFAULT_RISK_LIMITS);
  const fetchOpt = opts.fetchFn ? { fetchFn: opts.fetchFn } : {};
  const executor = new PaperExecutor({
    risk,
    jupiter,
    latencyMs: opts.paper?.latencyMs ?? 1500,
    failRate: opts.paper?.failRate ?? 0.05,
    rng: seededRng(opts.paper?.seed ?? Date.now()),
    sleep: (ms) => sleep(ms),
  });
  let engineRef: BotEngine | null = null;
  const feed = opts.disableFeed
    ? null
    : new PumpPortalFeed({
        getApiKey: () => secrets.get('pumpPortalApiKey'),
        logger: logger.child({ mod: 'pumpportal' }),
        wantNewTokens: () => strategies.some((s) => s.enabled && s.universe === 'curve'),
        onNewToken: (e) => engineRef?.discover({ mint: e.mint, source: 'new', symbol: e.symbol, name: e.name, creator: e.creator, launchpad: 'pump.fun', createdAt: new Date().toISOString() }),
        onMigration: (e) => engineRef?.discover({ mint: e.mint, source: 'migration', launchpad: 'pump.fun', graduatedAt: new Date().toISOString() }),
      });
  // ---------------------------------------------------------------- LIVE (M4)
  const vault = new KeyVault(opts.vaultStorage ?? new FileVaultStorage(join(config.dataDir, 'vault.json')));
  const orders = new LiveOrderStore(db);
  const liveExecutor = new LiveExecutor({
    vault,
    risk,
    inspector: new TxInspector(rpc),
    jupiter: new JupiterTradeClient({ baseUrl: config.endpoints.jupiterBaseUrl, getApiKey: () => secrets.get('jupiterApiKey'), mainLimiter: jupiter.limiter, ...fetchOpt }),
    orders,
    rpc,
    logger: logger.child({ mod: 'live' }),
    maxPriorityFeeLamports: 2_000_000n,
  });
  const gateFor = (s: StrategyConfig) =>
    evaluateGate(s.id, s.name, store.closedPnls(s.id, 'PAPER'), (s.sizing.budgetSol * risk.config.dailyLossLimitPct) / 100);

  const candles = new CandleStore(db);
  const events = new EventLog(db);
  const notifier = new Notifier({ settings: settingsRepo, secrets, logger: logger.child({ mod: 'notify' }), ...fetchOpt });
  const dex = new DexScreenerClient(fetchOpt);
  const rug = new RugCheckClient(fetchOpt);
  const engine = new BotEngine({
    live: { executor: liveExecutor, vault, gate: gateFor },
    candles,
    events,
    notifier,
    store,
    risk,
    executor,
    jupiter,
    dex,
    rug,
    feed,
    strategies,
    logger: logger.child({ mod: 'bot' }),
    emit: (ev) => api.broadcast(ev),
    usdPerEur: () => fx.cachedRate(),
    ...(opts.timings ? { timings: opts.timings } : {}),
  });
  engineRef = engine;
  const botWallet = new BotWalletService({
    vault,
    executor: liveExecutor,
    risk,
    settings: settingsRepo,
    rpc,
    logger: logger.child({ mod: 'bot-wallet' }),
    mainWalletAddress: () => mainWallet.address,
    onEvent: (level, type, message) => {
      const ev = events.add({ level, type, message });
      api.broadcast({ type: 'event', data: ev });
    },
  });
  const botWalletStatus = async () => {
    const st = await botWallet.status();
    return {
      ...st,
      mode: engine.botMode,
      gates: strategies.filter((s) => s.enabled).map(gateFor),
      liveLimits: { perTradeSol: risk.config.liveMaxSolPerTrade, maxExposureSol: risk.config.liveMaxExposureSol, testSwapSol: TEST_SWAP_SOL },
      liveOpenPositions: store.openPositions(undefined, 'LIVE').length,
      orders: orders.recent(10).map((o) => ({ id: o.id, purpose: o.purpose, side: o.side, mint: o.mint, status: o.status, signature: o.signature, error: o.error, createdAt: o.created_at })),
    };
  };
  const tokens = new TokenService({ store, candles, gecko: new GeckoTerminalClient(fetchOpt), dex, rug, strategies });

  const settings = (): Settings => ({
    mainWalletAddress: mainWallet.address,
    secrets: secrets.status(),
    usingPublicRpc: rpcSetup.usingPublic,
  });
  const health = (): Health => ({
    ok: true,
    version: CORE_VERSION,
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
    mode: engine.botMode,
    state: engine.botState,
  });

  const api = new ApiServer({
    host: config.api.host,
    port: config.api.port,
    token: opts.apiToken,
    allowedOrigins: config.api.allowedOrigins,
    logger: logger.child({ mod: 'api' }),
    handlers: {
      health,
      settings,
      setMainWallet: async (address) => {
        mainWallet.setAddress(address);
        const s = settings();
        api.broadcast({ type: 'settings', data: s });
        return s;
      },
      mainWallet: async (refresh) => {
        if (!mainWallet.address) return undefined;
        if (refresh || !mainWallet.overview) return mainWallet.refresh(refresh);
        return mainWallet.overview;
      },
      mainWalletHistory: (range) => mainWallet.history(range),
      botStatus: () => engine.status(),
      botCommand: (cmd) => engine.command(cmd),
      candidates: (limit) => store.candidates(limit),
      positions: (limit) => engine.positions(limit),
      trades: (limit) => store.trades(limit),
      sellPosition: (id) => engine.manualSell(id),
      strategies: () => strategies,
      tokenDetail: (mint) => tokens.detail(mint),
      tokenChart: (mint, tf) => tokens.chart(mint, tf),
      events: (limit) => events.recent(limit),
      notificationSettings: () => notifier.settings,
      setNotificationSettings: (input) => notifier.setSettings(input),
      testNotifications: () => notifier.test(),
      botWallet: botWalletStatus,
      botWalletCreate: (pw) => botWallet.create(pw),
      botWalletImport: (secret, pw) => botWallet.import(secret, pw),
      botWalletUnlock: async (pw) => {
        await vault.unlock(pw);
        return botWalletStatus();
      },
      botWalletLock: async () => {
        if (engine.botMode === 'LIVE') engine.setMode('PAPER');
        vault.lock();
        return botWalletStatus();
      },
      botWalletExport: async (pw) => ({ backupSecret: await vault.exportSecret(pw) }),
      whitelistSet: async (addr, pw) => {
        await botWallet.setWhitelist(addr, pw);
        return botWalletStatus();
      },
      whitelistCancel: async () => {
        botWallet.cancelPendingWhitelist();
        return botWalletStatus();
      },
      withdraw: (amount, pw) => botWallet.withdraw(amount, pw),
      testSwap: (pw) => botWallet.testSwap(pw),
      setMode: async (mode, pw, ack) => {
        if (mode === 'LIVE') {
          if (!ack) throw Object.assign(new Error('Bitte die Risiken ausdrücklich bestätigen.'), { code: 'BAD_REQUEST' });
          if (!pw) throw Object.assign(new Error('Passwort erforderlich.'), { code: 'BAD_REQUEST' });
          await vault.verifyPassword(pw);
        }
        return engine.setMode(mode);
      },
      emergency: (sellAll) => engine.emergencyStop(sellAll),
    },
  });

  mainWallet.onUpdate((o) => api.broadcast({ type: 'wallet.main', data: o }));
  secrets.onChange((changed) => {
    logger.info('secrets updated', { changed });
    if (changed.includes('rpcPrimaryUrl') || changed.includes('rpcSecondaryUrl')) {
      rpcSetup = buildRpcEndpoints(secrets, config.endpoints.publicRpcUrl);
      rpc.setEndpoints(rpcSetup.endpoints);
    }
    if (changed.includes('jupiterApiKey')) jupiter.syncLimit();
    api.broadcast({ type: 'settings', data: settings() });
    if (mainWallet.address) void mainWallet.refresh(false).catch(() => {});
  });

  return {
    config,
    logger,
    secrets,
    db,
    mainWallet,
    rpc,
    engine,
    notifier,
    vault,
    async start() {
      const port = await api.listen();
      mainWallet.start();
      engine.init();
      candles.prune(Date.now());
      logger.info('core started', { port, rpc: rpc.labels, usingPublicRpc: rpcSetup.usingPublic });
      return { port };
    },
    async stop() {
      engine.shutdown();
      mainWallet.stop();
      await api.close();
      db.close();
      logger.info('core stopped');
    },
  };
}
