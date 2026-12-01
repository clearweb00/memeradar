/**
 * LIVE execution via Jupiter: order -> TxInspector -> sign locally -> execute.
 *
 * Guarantees:
 *  - Only RiskGuard-approved, unused orders are executed (consume()).
 *  - The bot key never leaves the vault; signing happens in-process with a
 *    non-extractable key.
 *  - Nothing is signed that the TxInspector rejected.
 *  - The signature is persisted BEFORE sending; a lost /execute response is
 *    resolved on-chain (signature status until the blockhash expires), never by
 *    blindly sending a second order.
 */
import {
  address,
  appendTransactionMessageInstruction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signature as toSignature,
  type Signature,
} from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { Priority } from '../infra/rateLimiter.js';
import { sleep } from '../infra/backoff.js';
import type { Logger } from '../infra/logger.js';
import type { RpcPool } from '../solana/rpcPool.js';
import type { KeyVault } from '../wallet/vault.js';
import type { ApprovedOrder, RiskGuard } from '../bot/risk.js';
import type { Fill } from '../bot/paperExecutor.js';
import type { JupiterTradeClient } from './jupiterTrade.js';
import type { LiveOrderStore } from './orderStore.js';
import { WSOL_MINT, type TxInspector } from './txInspector.js';

export class LiveExecutionError extends Error {
  constructor(
    message: string,
    readonly kind: 'rejected' | 'failed' | 'unknown' | 'blocked',
  ) {
    super(message);
    this.name = 'LiveExecutionError';
  }
}

const LAMPORTS = 1_000_000_000n;
const ATA_RENT_ALLOWANCE = 2_100_000n;
const BASE_FEE_ALLOWANCE = 20_000n;

export interface LiveExecutorDeps {
  vault: KeyVault;
  risk: RiskGuard;
  inspector: TxInspector;
  jupiter: JupiterTradeClient;
  orders: LiveOrderStore;
  rpc: RpcPool;
  logger: Logger;
  maxPriorityFeeLamports: bigint;
  /** Polling for signature status (tests use small values). */
  confirmPollMs?: number;
  confirmTimeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SwapContext {
  decimals: number;
  tokenProgram: string;
  purpose: string;
  positionId?: number | null;
}

export class LiveExecutor {
  constructor(private readonly d: LiveExecutorDeps) {}

  get ownerAddress(): string {
    return this.d.vault.unlockedSigner.address;
  }

  async buy(order: ApprovedOrder, ctx: SwapContext): Promise<Fill & { signature: string }> {
    const intent = this.d.risk.consume(order);
    if (intent.side !== 'buy') throw new Error('Expected a buy order');
    const lamports = BigInt(Math.floor(intent.sizeSol * 1e9));
    const r = await this.swap({
      side: 'buy',
      inputMint: WSOL_MINT,
      outputMint: intent.mint,
      mint: intent.mint,
      amount: lamports,
      slippageBps: intent.slippageBps,
      strategyId: intent.strategyId,
      ctx,
    });
    const qty = Number(r.outAmount) / 10 ** ctx.decimals;
    const spent = Number(r.inAmount + r.networkLamports) / 1e9;
    return { qty, solAmount: spent, feeSol: r.feeSol + Number(r.networkLamports) / 1e9, source: 'jupiter-quote', signature: r.signature };
  }

  async sell(order: ApprovedOrder, ctx: SwapContext): Promise<Fill & { signature: string }> {
    const intent = this.d.risk.consume(order);
    if (intent.side !== 'sell') throw new Error('Expected a sell order');
    const raw = BigInt(Math.floor(intent.qty * 10 ** ctx.decimals));
    const r = await this.swap({
      side: 'sell',
      inputMint: intent.mint,
      outputMint: WSOL_MINT,
      mint: intent.mint,
      amount: raw,
      slippageBps: intent.slippageBps,
      strategyId: intent.strategyId,
      ctx,
    });
    const received = Number(r.outAmount - r.networkLamports) / 1e9;
    return { qty: intent.qty, solAmount: Math.max(0, received), feeSol: r.feeSol + Number(r.networkLamports) / 1e9, source: 'jupiter-quote', signature: r.signature };
  }

  private async swap(p: {
    side: 'buy' | 'sell';
    inputMint: string;
    outputMint: string;
    mint: string;
    amount: bigint;
    slippageBps: number;
    strategyId: string | null;
    ctx: SwapContext;
  }): Promise<{ signature: string; inAmount: bigint; outAmount: bigint; feeSol: number; networkLamports: bigint }> {
    const signer = this.d.vault.unlockedSigner;
    if (this.d.orders.hasUnresolvedFor(p.mint)) {
      throw new LiveExecutionError('Für diesen Token läuft noch eine ungeklärte Order – keine neue Order.', 'blocked');
    }
    const orderId = this.d.orders.create({ purpose: p.ctx.purpose, strategyId: p.strategyId, positionId: p.ctx.positionId ?? null, side: p.side, mint: p.mint, inAmount: p.amount });
    let jup;
    try {
      jup = await this.d.jupiter.order({
        inputMint: p.inputMint,
        outputMint: p.outputMint,
        amount: p.amount,
        taker: signer.address,
        slippageBps: p.slippageBps,
        priority: p.side === 'sell' ? Priority.Exit : Priority.Buy,
      });
    } catch (err) {
      this.d.orders.resolve(orderId, 'failed', { error: (err as Error).message });
      throw new LiveExecutionError(`Order nicht verfügbar: ${(err as Error).message}`, 'failed');
    }

    const txBytes = new Uint8Array(Buffer.from(jup.transaction!, 'base64'));
    const minOut = BigInt(jup.otherAmountThreshold);
    const feeAllowance = this.d.maxPriorityFeeLamports + BASE_FEE_ALLOWANCE;
    const inspection = await this.d.inspector.inspect(txBytes, {
      owner: signer.address,
      side: p.side,
      mint: p.mint,
      tokenProgram: p.ctx.tokenProgram,
      maxSolOutLamports: p.side === 'buy' ? p.amount + feeAllowance + ATA_RENT_ALLOWANCE : feeAllowance,
      minSolInLamports: p.side === 'sell' ? minOut - feeAllowance : 0n,
      minTokenIn: p.side === 'buy' ? minOut : 0n,
      maxTokenOut: p.side === 'sell' ? p.amount : 0n,
      maxPriorityFeeLamports: this.d.maxPriorityFeeLamports,
    });
    if (!inspection.ok) {
      this.d.orders.resolve(orderId, 'failed', { error: `TxInspector: ${inspection.reason}` });
      this.d.logger.warn('transaction rejected by inspector', { orderId, reason: inspection.reason });
      throw new LiveExecutionError(`Transaktion abgelehnt (TxInspector): ${inspection.reason}`, 'rejected');
    }

    // Sign exactly the bytes that were inspected.
    const tx = getTransactionDecoder().decode(txBytes);
    const signed = await partiallySignTransaction([signer.keyPair], tx);
    const sig = getSignatureFromTransaction(signed);
    const lvbh = jup.lastValidBlockHeight === null || jup.lastValidBlockHeight === undefined ? null : String(jup.lastValidBlockHeight);
    this.d.orders.markSigned(orderId, jup.requestId, sig, lvbh);
    const networkLamports = 5_000n + inspection.priorityFeeLamports;
    const feeSol = (Number(p.side === 'buy' ? p.amount : BigInt(jup.outAmount)) / 1e9) * ((jup.feeBps ?? 0) / 10_000);

    let result;
    try {
      result = await this.d.jupiter.execute(getBase64EncodedWireTransaction(signed), jup.requestId, lvbh);
    } catch (err) {
      this.d.logger.warn('execute response lost, resolving on-chain', { orderId, err });
      return this.resolveOnChain(orderId, sig, lvbh, inspection, p.side, feeSol, networkLamports);
    }
    if (result.status === 'Success') {
      const inAmount = BigInt(result.totalInputAmount ?? result.inputAmountResult ?? p.amount.toString());
      const outAmount = BigInt(result.totalOutputAmount ?? result.outputAmountResult ?? jup.outAmount);
      this.d.orders.resolve(orderId, 'confirmed', { outAmount });
      return { signature: result.signature ?? sig, inAmount, outAmount, feeSol, networkLamports };
    }
    this.d.orders.resolve(orderId, 'failed', { error: `${result.code ?? ''} ${result.error ?? 'Failed'}`.trim() });
    throw new LiveExecutionError(`Transaktion fehlgeschlagen (Code ${result.code ?? '?'}): ${result.error ?? ''}`, 'failed');
  }

  /** Signature status polling until landed, failed, or the blockhash expired. */
  private async resolveOnChain(
    orderId: number,
    sig: string,
    lastValidBlockHeight: string | null,
    inspection: { solDelta: bigint; tokenDelta: bigint },
    side: 'buy' | 'sell',
    feeSol: number,
    networkLamports: bigint,
  ): Promise<{ signature: string; inAmount: bigint; outAmount: bigint; feeSol: number; networkLamports: bigint }> {
    const pause = this.d.sleepFn ?? sleep;
    const deadline = Date.now() + (this.d.confirmTimeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const st = await this.d.rpc.rpc.getSignatureStatuses([toSignature(sig)], { searchTransactionHistory: true }).send().catch(() => null);
      const s = st?.value[0];
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
        if (s.err) {
          this.d.orders.resolve(orderId, 'failed', { error: 'on-chain Fehler' });
          throw new LiveExecutionError('Transaktion on-chain fehlgeschlagen', 'failed');
        }
        // Amounts from the inspected simulation (best available estimate without the execute response).
        const inAmount = side === 'buy' ? -inspection.solDelta - networkLamports : -inspection.tokenDelta;
        const outAmount = side === 'buy' ? inspection.tokenDelta : inspection.solDelta + networkLamports;
        this.d.orders.resolve(orderId, 'confirmed', { outAmount, error: 'Beträge aus Simulation (Execute-Antwort verloren)' });
        return { signature: sig, inAmount, outAmount, feeSol, networkLamports };
      }
      if (lastValidBlockHeight) {
        const height = await this.d.rpc.rpc.getBlockHeight({ commitment: 'confirmed' }).send().catch(() => null);
        if (height !== null && height > BigInt(lastValidBlockHeight)) {
          this.d.orders.resolve(orderId, 'failed', { error: 'Blockhash abgelaufen, nicht gelandet' });
          throw new LiveExecutionError('Transaktion nicht gelandet (abgelaufen)', 'failed');
        }
      }
      await pause(this.d.confirmPollMs ?? 2_000);
    }
    this.d.orders.resolve(orderId, 'unknown', { error: 'Status ungeklärt' });
    throw new LiveExecutionError('Status der Transaktion ungeklärt – bitte auf Solscan prüfen', 'unknown');
  }

  /** On start: settle orders a crash left behind (signed but never resolved). */
  async reconcile(): Promise<number> {
    let n = 0;
    for (const o of this.d.orders.unresolved()) {
      if (!o.signature) {
        this.d.orders.resolve(o.id, 'failed', { error: 'vor dem Signieren abgebrochen' });
        n++;
        continue;
      }
      const st = await this.d.rpc.rpc.getSignatureStatuses([toSignature(o.signature)], { searchTransactionHistory: true }).send().catch(() => null);
      const s = st?.value[0];
      if (s && !s.err && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
        this.d.orders.resolve(o.id, 'unknown', { error: 'gelandet, aber Beträge ungeklärt – bitte Bestand prüfen' });
      } else if (s?.err) {
        this.d.orders.resolve(o.id, 'failed', { error: 'on-chain Fehler' });
      } else {
        const height = await this.d.rpc.rpc.getBlockHeight().send().catch(() => null);
        if (o.last_valid_block_height && height !== null && height > BigInt(o.last_valid_block_height)) {
          this.d.orders.resolve(o.id, 'failed', { error: 'nicht gelandet (abgelaufen)' });
        }
      }
      n++;
    }
    return n;
  }

  /** Manual SOL withdrawal to the (verified, whitelisted) destination. */
  async withdraw(to: string, lamports: bigint | 'max'): Promise<{ signature: string; lamports: bigint }> {
    const signer = this.d.vault.unlockedSigner;
    const balance = (await this.d.rpc.rpc.getBalance(signer.address, { commitment: 'confirmed' }).send()).value;
    const fee = 5_000n;
    const amount = lamports === 'max' ? balance - fee : lamports;
    if (amount <= 0n || amount + fee > balance) throw new LiveExecutionError('Guthaben reicht nicht für diese Überweisung', 'blocked');
    const { value: bh } = await this.d.rpc.rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
      (m) => appendTransactionMessageInstruction(getTransferSolInstruction({ source: signer, destination: address(to), amount }), m),
    );
    const signed = await signTransactionMessageWithSigners(msg);
    const sig = getSignatureFromTransaction(signed);
    await this.d.rpc.rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    await this.waitConfirmed(sig, bh.lastValidBlockHeight);
    return { signature: sig, lamports: amount };
  }

  private async waitConfirmed(sig: Signature, lastValidBlockHeight: bigint): Promise<void> {
    const pause = this.d.sleepFn ?? sleep;
    const deadline = Date.now() + (this.d.confirmTimeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const s = (await this.d.rpc.rpc.getSignatureStatuses([sig]).send().catch(() => null))?.value[0];
      if (s?.err) throw new LiveExecutionError('Überweisung on-chain fehlgeschlagen', 'failed');
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return;
      const h = await this.d.rpc.rpc.getBlockHeight().send().catch(() => null);
      if (h !== null && h > lastValidBlockHeight) throw new LiveExecutionError('Überweisung nicht gelandet (abgelaufen)', 'failed');
      await pause(this.d.confirmPollMs ?? 2_000);
    }
    throw new LiveExecutionError('Status der Überweisung ungeklärt – bitte auf Solscan prüfen', 'unknown');
  }

  async solBalance(): Promise<number> {
    const v = (await this.d.rpc.rpc.getBalance(this.d.vault.unlockedSigner.address, { commitment: 'confirmed' }).send()).value;
    return Number(v) / Number(LAMPORTS);
  }
}
