/**
 * M4: live executor (mocked Jupiter + RPC), LIVE gate, withdrawal.
 */
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
} from '@solana/kit';
import { findAssociatedTokenPda } from '@solana-program/token';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_RISK_LIMITS, RiskGuard } from '../src/bot/risk.js';
import { nullLogger } from '../src/infra/logger.js';
import { RateLimiter } from '../src/infra/rateLimiter.js';
import { evaluateGate, maxDrawdown } from '../src/live/gate.js';
import { JupiterTradeClient } from '../src/live/jupiterTrade.js';
import { LiveExecutionError, LiveExecutor } from '../src/live/liveExecutor.js';
import { LiveOrderStore } from '../src/live/orderStore.js';
import { PROGRAMS, TxInspector, WSOL_MINT } from '../src/live/txInspector.js';
import { RpcPool } from '../src/solana/rpcPool.js';
import { Db } from '../src/store/db.js';
import { KeyVault, MemoryVaultStorage } from '../src/wallet/vault.js';
import { startMockRpc } from './helpers.js';

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PW = 'ein-sicheres-passwort';

describe('LIVE gate', () => {
  it('computes drawdown and requires 100 trades, positive expectancy and bounded drawdown', () => {
    expect(maxDrawdown([1, -2, 1, -3, 5])).toBe(4);
    const few = evaluateGate('s', 'S', [0.01, 0.02], 1);
    expect(few.passed).toBe(false);
    expect(few.reasons[0]).toContain('2 von 100');
    const losing = evaluateGate('s', 'S', Array.from({ length: 120 }, () => -0.001), 1);
    expect(losing.reasons.join()).toContain('Expectancy');
    const wild = evaluateGate('s', 'S', [...Array.from({ length: 100 }, () => 0.05), -4, ...Array.from({ length: 10 }, () => 0.05)], 1);
    expect(wild.reasons.join()).toContain('Drawdown');
    const good = evaluateGate('s', 'S', Array.from({ length: 110 }, (_, i) => (i % 3 === 0 ? -0.01 : 0.012)), 1);
    expect(good).toMatchObject({ passed: true, trades: 110 });
  });
});

describe('LiveExecutor', () => {
  let owner: string;
  let vault: KeyVault;
  let risk: RiskGuard;
  let orders: LiveOrderStore;
  let rpcClose: () => Promise<void>;
  let executor: LiveExecutor;
  let wsolAta: string;
  let mintAta: string;
  const calls: { execute: unknown[]; orders: number; sent: string[] } = { execute: [], orders: 0, sent: [] };
  const sim = { tokenIn: 1_000_000n, solOut: 10_010_000n, sigStatus: null as null | 'confirmed' | 'error', height: 100n };
  let mode: { tx: 'benign' | 'evil'; execute: 'ok' | 'failed' | 'lost' } = { tx: 'benign', execute: 'ok' };

  const le = (n: bigint, bytes: number) => {
    const b = Buffer.alloc(bytes);
    for (let i = 0; i < bytes; i++) b[i] = Number((n >> BigInt(8 * i)) & 0xffn);
    return b;
  };
  const ix = (program: string, accounts: [string, AccountRole][], data: number[] | Buffer): Instruction => ({
    programAddress: address(program),
    accounts: accounts.map(([a, role]) => ({ address: address(a), role })),
    data: new Uint8Array(data),
  });
  const buildTx = (evil: boolean) => {
    const ixs = [
      ix(PROGRAMS.system, [[owner, AccountRole.WRITABLE_SIGNER], [evil ? MINT : wsolAta, AccountRole.WRITABLE]], Buffer.concat([le(2n, 4), le(10_000_000n, 8)])),
      ix(PROGRAMS.jupiterV6, [[owner, AccountRole.WRITABLE_SIGNER], [mintAta, AccountRole.WRITABLE]], [1, 2, 3]),
    ];
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(owner), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash('11111111111111111111111111111111'), lastValidBlockHeight: 150n }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    return Buffer.from(getTransactionEncoder().encode(compileTransaction(msg))).toString('base64');
  };
  const tokenB64 = (amount: bigint) => {
    const d = Buffer.alloc(165);
    d.writeBigUInt64LE(amount, 64);
    return d.toString('base64');
  };

  beforeEach(async () => {
    Object.assign(sim, { tokenIn: 1_000_000n, solOut: 10_010_000n, sigStatus: null, height: 100n });
    mode = { tx: 'benign', execute: 'ok' };
    calls.execute = [];
    calls.orders = 0;
    calls.sent = [];
    vault = new KeyVault(new MemoryVaultStorage());
    owner = (await vault.create(PW)).address;
    [wsolAta] = (await findAssociatedTokenPda({ owner: address(owner), mint: address(WSOL_MINT), tokenProgram: address(PROGRAMS.token) })) as unknown as [string];
    [mintAta] = (await findAssociatedTokenPda({ owner: address(owner), mint: address(MINT), tokenProgram: address(PROGRAMS.token) })) as unknown as [string];
    const rpc = await startMockRpc((method, params) => {
      if (method === 'getMultipleAccounts') {
        return { result: { context: { slot: 1 }, value: [{ lamports: 1_000_000_000, data: ['', 'base64'], owner: PROGRAMS.system, executable: false, rentEpoch: 0, space: 0 }, null, null] } };
      }
      if (method === 'simulateTransaction') {
        return {
          result: {
            context: { slot: 1 },
            value: {
              err: null,
              accounts: [
                { lamports: Number(1_000_000_000n - sim.solOut - 2_039_280n), data: ['', 'base64'], owner: PROGRAMS.system, executable: false, rentEpoch: 0, space: 0 },
                null,
                { lamports: 2_039_280, data: [tokenB64(sim.tokenIn), 'base64'], owner: PROGRAMS.token, executable: false, rentEpoch: 0, space: 165 },
              ],
            },
          },
        };
      }
      if (method === 'getSignatureStatuses') {
        const s = sim.sigStatus;
        return { result: { context: { slot: 1 }, value: [s === null ? null : { slot: 1, confirmations: 1, err: s === 'error' ? { InstructionError: [0, 'x'] } : null, confirmationStatus: 'confirmed' }] } };
      }
      if (method === 'getBlockHeight') return { result: Number(sim.height) };
      if (method === 'getBalance') return { result: { context: { slot: 1 }, value: 500_000_000 } };
      if (method === 'getLatestBlockhash') return { result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 200 } } };
      if (method === 'sendTransaction') {
        calls.sent.push(params[0] as string);
        sim.sigStatus = 'confirmed';
        return { result: 'sig' };
      }
      return { error: { code: -32601, message: method } };
    });
    rpcClose = rpc.close;
    const pool = new RpcPool([{ url: rpc.url, label: 'mock' }], { logger: nullLogger });
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/swap/v2/order')) {
        calls.orders++;
        expect(url).toContain('excludeRouters=jupiterz,dflow,okx');
        expect(url).toContain(`taker=${owner}`);
        return Response.json({ requestId: 'req-1', transaction: buildTx(mode.tx === 'evil'), outAmount: '1000000', otherAmountThreshold: '990000', feeBps: 50, lastValidBlockHeight: 150, router: 'metis' });
      }
      if (url.includes('/swap/v2/execute')) {
        calls.execute.push(JSON.parse(String(init?.body)));
        if (mode.execute === 'lost') throw new TypeError('fetch failed');
        if (mode.execute === 'failed') return Response.json({ status: 'Failed', code: -1005, error: 'expired' });
        return Response.json({ status: 'Success', signature: 'SIG', totalInputAmount: '10000000', totalOutputAmount: '1000500' });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    risk = new RiskGuard(DEFAULT_RISK_LIMITS);
    orders = new LiveOrderStore(new Db(':memory:'));
    executor = new LiveExecutor({
      vault,
      risk,
      inspector: new TxInspector(pool),
      jupiter: new JupiterTradeClient({ baseUrl: 'https://api.jup.ag', getApiKey: () => 'k', mainLimiter: new RateLimiter('t', 100, 1000), fetchFn }),
      orders,
      rpc: pool,
      logger: nullLogger,
      maxPriorityFeeLamports: 2_000_000n,
      confirmPollMs: 1,
      confirmTimeoutMs: 200,
      sleepFn: async () => {},
    });
  });
  afterEach(async () => rpcClose());

  const approveBuy = () => {
    const d = risk.approveManual({ side: 'buy', strategyId: 't', mint: MINT, symbol: 'USDC', sizeSol: 0.01, slippageBps: 100, priceImpactPct: 0, dataAgeSec: 0, reason: 'test' });
    if (!d.ok) throw new Error(d.reason);
    return d.order;
  };
  const ctx = { decimals: 6, tokenProgram: PROGRAMS.token, purpose: 'test' };

  it('inspects, signs locally and executes; persists the order', async () => {
    const fill = await executor.buy(approveBuy(), ctx);
    expect(fill).toMatchObject({ qty: 1.0005, signature: 'SIG', source: 'jupiter-quote' });
    expect(fill.solAmount).toBeCloseTo(0.010005, 6); // 0.01 SOL + 5000 lamports signature fee
    const body = calls.execute[0] as { signedTransaction: string; requestId: string };
    expect(body.requestId).toBe('req-1');
    const signed = getTransactionDecoder().decode(Buffer.from(body.signedTransaction, 'base64'));
    expect(Object.keys(signed.signatures)).toEqual([owner]);
    expect([...(signed.signatures[owner as never] as unknown as Uint8Array)].some((b) => b !== 0)).toBe(true);
    expect(orders.recent(1)[0]).toMatchObject({ status: 'confirmed', side: 'buy', out_amount: '1000500' });
  });

  it('never signs or sends a transaction the inspector rejects', async () => {
    mode.tx = 'evil';
    const err = await executor.buy(approveBuy(), ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LiveExecutionError);
    expect((err as LiveExecutionError).kind).toBe('rejected');
    expect((err as Error).message).toContain('fremde Adresse');
    expect(calls.execute).toHaveLength(0);
    expect(orders.recent(1)[0]!.status).toBe('failed');
  });

  it('rejects when the simulated output is below the minimum', async () => {
    sim.tokenIn = 10n;
    await expect(executor.buy(approveBuy(), ctx)).rejects.toThrow('Token statt');
    expect(calls.execute).toHaveLength(0);
  });

  it('reports Jupiter failures without retrying blindly', async () => {
    mode.execute = 'failed';
    await expect(executor.buy(approveBuy(), ctx)).rejects.toThrow('-1005');
    expect(calls.execute).toHaveLength(1);
    expect(calls.orders).toBe(1);
  });

  it('resolves a lost /execute response on-chain (landed)', async () => {
    mode.execute = 'lost';
    sim.sigStatus = 'confirmed';
    const fill = await executor.buy(approveBuy(), ctx);
    expect(fill.qty).toBe(1); // tokens from the inspected simulation
    expect(orders.recent(1)[0]!.status).toBe('confirmed');
    expect(calls.execute).toHaveLength(1); // not resent
  });

  it('marks a lost order failed once the blockhash expired', async () => {
    mode.execute = 'lost';
    sim.height = 151n; // > lastValidBlockHeight 150
    await expect(executor.buy(approveBuy(), ctx)).rejects.toThrow('abgelaufen');
    expect(orders.recent(1)[0]!.status).toBe('failed');
  });

  it('blocks new orders for a mint while an earlier one is unresolved', async () => {
    mode.execute = 'lost'; // never confirmed, not expired -> unknown after timeout
    await expect(executor.buy(approveBuy(), ctx)).rejects.toThrow('ungeklärt');
    expect(orders.recent(1)[0]!.status).toBe('unknown');
    mode.execute = 'ok';
    await expect(executor.buy(approveBuy(), ctx)).rejects.toThrow('ungeklärte Order');
    expect(calls.orders).toBe(1);
  });

  it('requires an unlocked vault and single-use approvals', async () => {
    const order = approveBuy();
    vault.lock();
    await expect(executor.buy(order, ctx)).rejects.toThrow('gesperrt');
    await vault.unlock(PW);
    await expect(executor.buy(order, ctx)).rejects.toThrow('bereits verwendet');
  });

  it('withdraws to the given destination and waits for confirmation', async () => {
    const dest = (await new KeyVault(new MemoryVaultStorage()).create(PW)).address;
    const r = await executor.withdraw(dest, 'max');
    expect(r.lamports).toBe(500_000_000n - 5_000n);
    expect(calls.sent).toHaveLength(1);
    const tx = getTransactionDecoder().decode(Buffer.from(calls.sent[0]!, 'base64'));
    expect(Buffer.from(tx.messageBytes).includes(Buffer.from(new Uint8Array(32)))).toBe(true); // system program id present
    expect(Object.keys(tx.signatures)).toEqual([owner]);
  });
});
