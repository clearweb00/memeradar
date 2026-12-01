/**
 * Bot wallet service: vault lifecycle, whitelist (24 h delay for changes),
 * manual withdrawals to the whitelisted main wallet, and the manual
 * execution test (0.01 SOL -> USDC -> SOL). Every money-moving action
 * re-checks the password.
 */
import { isValidSolanaAddress } from '@memeradar/shared';
import type { Logger } from '../infra/logger.js';
import type { RiskGuard } from '../bot/risk.js';
import type { SettingsRepo } from '../store/repos.js';
import type { RpcPool } from '../solana/rpcPool.js';
import { VaultError, type KeyVault } from '../wallet/vault.js';
import type { LiveExecutor } from './liveExecutor.js';
import { PROGRAMS } from './txInspector.js';

const WHITELIST_KEY = 'botWallet.whitelist';
export const WHITELIST_DELAY_MS = 24 * 3600_000;
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const TEST_SWAP_SOL = 0.01;

interface WhitelistState {
  active: string | null;
  pending: string | null;
  activatesAt: string | null;
}

export class BotWalletService {
  constructor(
    private readonly d: {
      vault: KeyVault;
      executor: LiveExecutor;
      risk: RiskGuard;
      settings: SettingsRepo;
      rpc: RpcPool;
      logger: Logger;
      mainWalletAddress: () => string | null;
      onEvent: (level: 'info' | 'warn' | 'error', type: string, message: string) => void;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  whitelist(): WhitelistState {
    const w = this.d.settings.get<WhitelistState>(WHITELIST_KEY) ?? { active: null, pending: null, activatesAt: null };
    if (w.pending && w.activatesAt && Date.parse(w.activatesAt) <= this.now()) {
      const promoted = { active: w.pending, pending: null, activatesAt: null };
      this.d.settings.set(WHITELIST_KEY, promoted);
      return promoted;
    }
    return w;
  }

  async status() {
    const v = await this.d.vault.status();
    let solBalance: number | null = null;
    if (v.address) {
      try {
        const bal = await this.d.rpc.rpc.getBalance(v.address as never, { commitment: 'confirmed' }).send();
        solBalance = Number(bal.value) / 1e9;
      } catch {
        solBalance = null;
      }
    }
    return { ...v, solBalance, whitelist: this.whitelist() };
  }

  async create(password: string) {
    const r = await this.d.vault.create(password);
    this.d.onEvent('info', 'wallet.create', `🔐 Bot-Wallet erstellt: ${r.address}`);
    return r;
  }

  async import(secret: string, password: string) {
    const forbidden = [this.d.mainWalletAddress(), this.whitelist().active, this.whitelist().pending].filter((x): x is string => Boolean(x));
    const r = await this.d.vault.import(secret, password, forbidden);
    this.d.onEvent('info', 'wallet.import', `🔐 Bot-Wallet importiert: ${r.address}`);
    return r;
  }

  async setWhitelist(addr: string, password: string): Promise<WhitelistState> {
    const a = addr.trim();
    if (!isValidSolanaAddress(a)) throw new VaultError('BAD_REQUEST', 'Keine gültige Solana-Adresse.');
    await this.d.vault.verifyPassword(password);
    const bot = (await this.d.vault.status()).address;
    if (a === bot) throw new VaultError('BAD_REQUEST', 'Die Whitelist-Adresse darf nicht die Bot-Wallet selbst sein.');
    const cur = this.whitelist();
    let next: WhitelistState;
    if (!cur.active) {
      next = { active: a, pending: null, activatesAt: null };
      this.d.onEvent('info', 'whitelist.set', `✅ Auszahlungsadresse festgelegt: ${a}`);
    } else if (cur.active === a) {
      next = { ...cur, pending: null, activatesAt: null };
    } else {
      next = { active: cur.active, pending: a, activatesAt: new Date(this.now() + WHITELIST_DELAY_MS).toISOString() };
      this.d.onEvent('warn', 'whitelist.change', `⏳ Neue Auszahlungsadresse ${a} wird erst in 24 Stunden aktiv (Schutz bei Missbrauch).`);
    }
    this.d.settings.set(WHITELIST_KEY, next);
    return next;
  }

  cancelPendingWhitelist(): WhitelistState {
    const cur = this.whitelist();
    const next = { active: cur.active, pending: null, activatesAt: null };
    this.d.settings.set(WHITELIST_KEY, next);
    if (cur.pending) this.d.onEvent('info', 'whitelist.cancel', 'Ausstehende Änderung der Auszahlungsadresse verworfen.');
    return next;
  }

  async withdraw(amountSol: number | 'max', password: string): Promise<{ signature: string; amountSol: number; to: string }> {
    await this.d.vault.verifyPassword(password);
    const to = this.whitelist().active;
    if (!to) throw new VaultError('BAD_REQUEST', 'Keine aktive Auszahlungsadresse hinterlegt.');
    if (amountSol !== 'max' && !(amountSol > 0)) throw new VaultError('BAD_REQUEST', 'Ungültiger Betrag.');
    const r = await this.d.executor.withdraw(to, amountSol === 'max' ? 'max' : BigInt(Math.round(amountSol * 1e9)));
    const sol = Number(r.lamports) / 1e9;
    this.d.onEvent('info', 'withdraw', `💸 ${sol.toFixed(4)} SOL an Hauptwallet überwiesen (${r.signature})`);
    return { signature: r.signature, amountSol: sol, to };
  }

  /** Manual end-to-end test of the LIVE path with a tiny amount (user confirmed + password). */
  async testSwap(password: string): Promise<{ buySignature: string; sellSignature: string; costSol: number }> {
    await this.d.vault.verifyPassword(password);
    const buy = this.d.risk.approveManual({
      side: 'buy',
      strategyId: 'manual-test',
      mint: USDC_MINT,
      symbol: 'USDC',
      sizeSol: TEST_SWAP_SOL,
      slippageBps: 100,
      priceImpactPct: 0,
      dataAgeSec: 0,
      reason: 'Ausführungstest',
    });
    if (!buy.ok) throw new VaultError('BAD_REQUEST', buy.reason);
    const ctx = { decimals: 6, tokenProgram: PROGRAMS.token, purpose: 'test-swap' };
    const bought = await this.d.executor.buy(buy.order, ctx);
    this.d.onEvent('info', 'test.buy', `🧪 Test-Kauf: ${bought.solAmount.toFixed(5)} SOL → ${bought.qty.toFixed(4)} USDC (${bought.signature})`);
    const sell = this.d.risk.approveManual({
      side: 'sell',
      strategyId: 'manual-test',
      mint: USDC_MINT,
      symbol: 'USDC',
      positionId: 0,
      qty: bought.qty,
      slippageBps: 100,
      reason: 'Ausführungstest',
    });
    if (!sell.ok) throw new VaultError('BAD_REQUEST', sell.reason);
    let sold;
    try {
      sold = await this.d.executor.sell(sell.order, ctx);
    } catch (err) {
      this.d.onEvent('error', 'test.sell', `⚠️ Test-Verkauf fehlgeschlagen – USDC liegen in der Bot-Wallet: ${(err as Error).message}`);
      throw err;
    }
    const cost = bought.solAmount - sold.solAmount;
    this.d.onEvent('info', 'test.sell', `🧪 Test-Verkauf: ${sold.qty.toFixed(4)} USDC → ${sold.solAmount.toFixed(5)} SOL · Kosten ${cost.toFixed(5)} SOL (${sold.signature})`);
    return { buySignature: bought.signature, sellSignature: sold.signature, costSol: cost };
  }
}

