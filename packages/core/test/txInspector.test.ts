/**
 * TxInspector against hand-built transactions (benign and malicious) and a
 * mocked RPC for lookup tables + simulation.
 */
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
} from '@solana/kit';
import { findAssociatedTokenPda } from '@solana-program/token';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nullLogger } from '../src/infra/logger.js';
import { PROGRAMS, TxInspector, WSOL_MINT, type SwapExpectation } from '../src/live/txInspector.js';
import { RpcPool } from '../src/solana/rpcPool.js';
import { startMockRpc } from './helpers.js';

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
let OWNER: string;
let WSOL_ATA: string;
let MINT_ATA: string;
const SOL = 1_000_000_000n;

/** Simulation scenario controlled per test. */
const scenario = { err: null as unknown, solOut: 10_010_000n, tokenIn: 1_000n, tokenOut: 0n, solIn: 0n };
let rpcClose: () => Promise<void>;
let inspector: TxInspector;

function tokenAccountB64(amount: bigint): string {
  const d = Buffer.alloc(165);
  d.writeBigUInt64LE(amount, 64);
  return d.toString('base64');
}

beforeAll(async () => {
  OWNER = (await generateKeyPairSigner()).address;
  [WSOL_ATA] = (await findAssociatedTokenPda({ owner: address(OWNER), mint: address(WSOL_MINT), tokenProgram: address(PROGRAMS.token) })) as unknown as [string];
  [MINT_ATA] = (await findAssociatedTokenPda({ owner: address(OWNER), mint: address(MINT), tokenProgram: address(PROGRAMS.token) })) as unknown as [string];
  const pre = { owner: 5n * SOL, token: 50_000n };
  const rpc = await startMockRpc((method) => {
    if (method === 'getMultipleAccounts') {
      return {
        result: {
          context: { slot: 1 },
          value: [
            { lamports: Number(pre.owner), data: ['', 'base64'], owner: PROGRAMS.system, executable: false, rentEpoch: 0, space: 0 },
            null,
            { lamports: 2_039_280, data: [tokenAccountB64(pre.token), 'base64'], owner: PROGRAMS.token, executable: false, rentEpoch: 0, space: 165 },
          ],
        },
      };
    }
    if (method === 'simulateTransaction') {
      if (scenario.err) return { result: { context: { slot: 1 }, value: { err: scenario.err, logs: [], accounts: null } } };
      const owner = pre.owner - scenario.solOut + scenario.solIn;
      const token = pre.token + scenario.tokenIn - scenario.tokenOut;
      return {
        result: {
          context: { slot: 1 },
          value: {
            err: null,
            logs: [],
            accounts: [
              { lamports: Number(owner), data: ['', 'base64'], owner: PROGRAMS.system, executable: false, rentEpoch: 0, space: 0 },
              null,
              { lamports: 2_039_280, data: [tokenAccountB64(token), 'base64'], owner: PROGRAMS.token, executable: false, rentEpoch: 0, space: 165 },
            ],
          },
        },
      };
    }
    return { error: { code: -32601, message: 'unexpected ' + method } };
  });
  rpcClose = rpc.close;
  inspector = new TxInspector(new RpcPool([{ url: rpc.url, label: 'mock' }], { logger: nullLogger }));
});
afterAll(async () => rpcClose());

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
const computeLimit = (units: number) => ix(PROGRAMS.computeBudget, [], Buffer.concat([Buffer.from([2]), le(BigInt(units), 4)]));
const computePrice = (micro: bigint) => ix(PROGRAMS.computeBudget, [], Buffer.concat([Buffer.from([3]), le(micro, 8)]));
const sysTransfer = (from: string, to: string, lamports: bigint) =>
  ix(PROGRAMS.system, [[from, AccountRole.WRITABLE_SIGNER], [to, AccountRole.WRITABLE]], Buffer.concat([le(2n, 4), le(lamports, 8)]));
const jupiter = () => ix(PROGRAMS.jupiterV6, [[OWNER, AccountRole.WRITABLE_SIGNER], [MINT_ATA, AccountRole.WRITABLE]], [229, 23, 203, 151, 122, 227, 173, 42]);
const syncNative = () => ix(PROGRAMS.token, [[WSOL_ATA, AccountRole.WRITABLE]], [17]);

function build(ixs: Instruction[], feePayer = OWNER): Uint8Array {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash('11111111111111111111111111111111'), lastValidBlockHeight: 0n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
}

const buyExp = (): SwapExpectation => ({
  owner: OWNER,
  side: 'buy',
  mint: MINT,
  tokenProgram: PROGRAMS.token,
  maxSolOutLamports: 10_000_000n + 3_000_000n,
  minSolInLamports: 0n,
  minTokenIn: 900n,
  maxTokenOut: 0n,
  maxPriorityFeeLamports: 2_000_000n,
});
const benign = () => [computeLimit(300_000), computePrice(10_000n), sysTransfer(OWNER, WSOL_ATA, 10_000_000n), syncNative(), jupiter()];

describe('TxInspector', () => {
  it('accepts a benign Jupiter-style buy', async () => {
    Object.assign(scenario, { err: null, solOut: 10_010_000n, tokenIn: 1_000n, tokenOut: 0n, solIn: 0n });
    const r = await inspector.inspect(build(benign()), buyExp());
    expect(r).toMatchObject({ ok: true, priorityFeeLamports: 3_000n, solDelta: -10_010_000n, tokenDelta: 1_000n });
  });

  it.each([
    ['unknown program', () => [...benign(), ix('Stake11111111111111111111111111111111111111', [[OWNER, AccountRole.WRITABLE_SIGNER]], [0])], 'Unbekanntes Programm'],
    ['SOL transfer to a stranger', () => [jupiter(), sysTransfer(OWNER, MINT, 5n * SOL)], 'fremde Adresse'],
    ['top-level token transfer', () => [jupiter(), ix(PROGRAMS.token, [[MINT_ATA, AccountRole.WRITABLE], [WSOL_ATA, AccountRole.WRITABLE], [OWNER, AccountRole.READONLY_SIGNER]], [3, ...le(1000n, 8)])], 'Token-Instruktion (3)'],
    ['approve delegate', () => [jupiter(), ix(PROGRAMS.token, [[MINT_ATA, AccountRole.WRITABLE], [MINT, AccountRole.READONLY], [OWNER, AccountRole.READONLY_SIGNER]], [4, ...le(1000n, 8)])], 'Token-Instruktion (4)'],
    ['set authority', () => [jupiter(), ix(PROGRAMS.token2022, [[MINT_ATA, AccountRole.WRITABLE], [OWNER, AccountRole.READONLY_SIGNER]], [6, 2, 0])], 'Token-Instruktion (6)'],
    ['close account to a stranger', () => [jupiter(), ix(PROGRAMS.token, [[WSOL_ATA, AccountRole.WRITABLE], [MINT, AccountRole.WRITABLE], [OWNER, AccountRole.READONLY_SIGNER]], [9])], 'fremde Adresse'],
    ['ATA for a foreign owner', () => [ix(PROGRAMS.ata, [[OWNER, AccountRole.WRITABLE_SIGNER], [MINT_ATA, AccountRole.WRITABLE], [MINT, AccountRole.READONLY]], [1]), jupiter()], 'fremden Besitzer'],
    ['excessive priority fee', () => [computeLimit(1_400_000), computePrice(10_000_000n), jupiter()], 'Priority Fee'],
    ['system allocate', () => [ix(PROGRAMS.system, [[OWNER, AccountRole.WRITABLE_SIGNER]], [...le(8n, 4), ...le(100n, 8)]), jupiter()], 'System-Instruktion'],
  ] as [string, () => Instruction[], string][])('rejects %s', async (_n, ixs, reason) => {
    Object.assign(scenario, { err: null, solOut: 10_010_000n, tokenIn: 1_000n });
    const r = await inspector.inspect(build(ixs()), buyExp());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it('rejects a foreign fee payer and additional signers', async () => {
    const other = (await generateKeyPairSigner()).address;
    expect(await inspector.inspect(build(benign(), other), buyExp())).toMatchObject({ ok: false, reason: expect.stringContaining('Fee-Payer') });
    const twoSigners = [...benign(), ix(PROGRAMS.jupiterV6, [[other, AccountRole.READONLY_SIGNER]], [1])];
    expect(await inspector.inspect(build(twoSigners), buyExp())).toMatchObject({ ok: false, reason: expect.stringContaining('Signer') });
  });

  it('rejects garbage bytes', async () => {
    expect(await inspector.inspect(new Uint8Array([1, 2, 3]), buyExp())).toMatchObject({ ok: false });
  });

  it('uses simulation: failing tx, SOL drain and too few tokens are rejected', async () => {
    Object.assign(scenario, { err: { InstructionError: [4, { Custom: 6001 }] } });
    expect(await inspector.inspect(build(benign()), buyExp())).toMatchObject({ ok: false, reason: expect.stringContaining('Simulation fehlgeschlagen') });
    Object.assign(scenario, { err: null, solOut: 2n * SOL, tokenIn: 1_000n });
    expect(await inspector.inspect(build(benign()), buyExp())).toMatchObject({ ok: false, reason: expect.stringContaining('Abfluss') });
    Object.assign(scenario, { solOut: 10_010_000n, tokenIn: 10n });
    expect(await inspector.inspect(build(benign()), buyExp())).toMatchObject({ ok: false, reason: expect.stringContaining('Token statt') });
  });

  it('checks sells: token outflow cap and minimum SOL received', async () => {
    const sellExp: SwapExpectation = { ...buyExp(), side: 'sell', maxSolOutLamports: 0n, minSolInLamports: 9_000_000n, minTokenIn: 0n, maxTokenOut: 1_000n };
    Object.assign(scenario, { err: null, solOut: 0n, tokenIn: 0n, tokenOut: 1_000n, solIn: 9_500_000n });
    expect(await inspector.inspect(build([computeLimit(200_000), jupiter()]), sellExp)).toMatchObject({ ok: true });
    Object.assign(scenario, { tokenOut: 40_000n });
    expect(await inspector.inspect(build([jupiter()]), sellExp)).toMatchObject({ ok: false, reason: expect.stringContaining('Token Abfluss') });
    Object.assign(scenario, { tokenOut: 1_000n, solIn: 1_000n });
    expect(await inspector.inspect(build([jupiter()]), sellExp)).toMatchObject({ ok: false, reason: expect.stringContaining('Zufluss') });
  });
});
