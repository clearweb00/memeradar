/**
 * TxInspector – last line of defence before the bot signs a transaction that a
 * third party (Jupiter) built.
 *
 * Static checks (offline, after resolving address lookup tables):
 *  - the bot is the fee payer and the ONLY signer
 *  - every top-level program is on the allow-list (Jupiter v6 / Metis route,
 *    Compute Budget, System, Token, Token-2022, Associated Token)
 *  - per-program instruction rules (e.g. System transfers only into the bot's
 *    own wSOL account, Token: no transfer/approve/set-authority/burn at top
 *    level, close-account refunds only to the bot)
 *  - priority fee (CU limit x CU price) below a cap
 * Dynamic check (simulation against the current chain state):
 *  - no error
 *  - SOL leaving the bot (incl. its wSOL/token accounts' rent) <= approved
 *  - tokens arriving >= approved minimum (buy) / tokens leaving <= approved (sell)
 *
 * Anything unknown => reject. A rejected transaction is never signed.
 */
import {
  address,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
} from '@solana/kit';
import { findAssociatedTokenPda } from '@solana-program/token';
import type { RpcPool } from '../solana/rpcPool.js';

export const PROGRAMS = {
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  system: '11111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  jupiterV6: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
} as const;
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

const ALLOWED = new Set<string>(Object.values(PROGRAMS));

export interface SwapExpectation {
  owner: string;
  side: 'buy' | 'sell';
  mint: string;
  tokenProgram: string;
  /** Upper bound of lamports that may leave the owner (incl. wSOL/ATA accounts). */
  maxSolOutLamports: bigint;
  /** Lower bound of lamports that must arrive (sell). */
  minSolInLamports: bigint;
  /** Buy: minimum raw tokens that must arrive. */
  minTokenIn: bigint;
  /** Sell: maximum raw tokens that may leave. */
  maxTokenOut: bigint;
  maxPriorityFeeLamports: bigint;
}

export type InspectionResult =
  | { ok: true; priorityFeeLamports: bigint; solDelta: bigint; tokenDelta: bigint; programs: string[] }
  | { ok: false; reason: string };

const u32 = (d: Uint8Array, o: number) => d[o]! | (d[o + 1]! << 8) | (d[o + 2]! << 16) | ((d[o + 3]! << 24) >>> 0);
const u64 = (d: Uint8Array, o: number) => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[o + i]!);
  return v;
};
const tokenAmountOf = (data: Uint8Array | null): bigint => (data && data.length >= 72 ? u64(data, 64) : 0n);

interface AccountState {
  lamports: bigint;
  data: Uint8Array | null;
}

export class TxInspector {
  constructor(private readonly rpc: RpcPool) {}

  /** Resolves static + lookup-table addresses (writable lookups first, then readonly, per table order). */
  async resolveKeys(message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>): Promise<string[]> {
    const keys: string[] = [...message.staticAccounts];
    const lookups = 'addressTableLookups' in message ? (message.addressTableLookups ?? []) : [];
    if (lookups.length === 0) return keys;
    const writable: string[] = [];
    const readonly: string[] = [];
    for (const l of lookups) {
      const table = l as unknown as { lookupTableAddress: Address; writableIndexes?: number[]; readonlyIndexes?: number[]; writableIndices?: number[]; readonlyIndices?: number[] };
      const info = await this.rpc.rpc.getAccountInfo(table.lookupTableAddress, { encoding: 'base64' }).send();
      if (!info.value) throw new Error(`Lookup-Tabelle nicht gefunden`);
      const data = Buffer.from(info.value.data[0], 'base64');
      const addrs: string[] = [];
      for (let off = 56; off + 32 <= data.length; off += 32) {
        addrs.push(address(bs58(data.subarray(off, off + 32))));
      }
      for (const i of table.writableIndexes ?? table.writableIndices ?? []) writable.push(addrs[i] ?? '?');
      for (const i of table.readonlyIndexes ?? table.readonlyIndices ?? []) readonly.push(addrs[i] ?? '?');
    }
    return [...keys, ...writable, ...readonly];
  }

  async inspect(txBytes: Uint8Array, exp: SwapExpectation): Promise<InspectionResult> {
    let message;
    try {
      const tx = getTransactionDecoder().decode(txBytes);
      message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    } catch {
      return { ok: false, reason: 'Transaktion nicht dekodierbar' };
    }
    if (message.version !== 0 && message.version !== 'legacy') return { ok: false, reason: `Transaktionsversion ${String(message.version)} nicht unterstützt` };
    if (message.staticAccounts[0] !== exp.owner) return { ok: false, reason: 'Fee-Payer ist nicht die Bot-Wallet' };
    if (message.header.numSignerAccounts !== 1) return { ok: false, reason: `Unerwartete Signer-Anzahl (${message.header.numSignerAccounts})` };

    let keys: string[];
    try {
      keys = await this.resolveKeys(message);
    } catch (err) {
      return { ok: false, reason: `Lookup-Tabellen nicht auflösbar: ${(err as Error).message}` };
    }
    const owner = exp.owner;
    const [wsolAta] = await findAssociatedTokenPda({ owner: address(owner), mint: address(WSOL_MINT), tokenProgram: address(PROGRAMS.token) });
    const [mintAta] = await findAssociatedTokenPda({ owner: address(owner), mint: address(exp.mint), tokenProgram: address(exp.tokenProgram) });

    let cuLimit: bigint | null = null;
    let cuPrice = 0n;
    const programs = new Set<string>();
    for (const ix of message.instructions) {
      if (ix.programAddressIndex >= message.staticAccounts.length) return { ok: false, reason: 'Programm über Lookup-Tabelle referenziert' };
      const program = keys[ix.programAddressIndex]!;
      programs.add(program);
      if (!ALLOWED.has(program)) return { ok: false, reason: `Unbekanntes Programm ${program}` };
      const data = new Uint8Array(ix.data ?? []);
      const acc = (i: number) => keys[(ix.accountIndices ?? [])[i] ?? -1];
      switch (program) {
        case PROGRAMS.computeBudget: {
          const kind = data[0];
          if (kind === 2) cuLimit = BigInt(u32(data, 1));
          else if (kind === 3) cuPrice = u64(data, 1);
          else if (kind !== 1 && kind !== 4) return { ok: false, reason: 'Unbekannte Compute-Budget-Instruktion' };
          break;
        }
        case PROGRAMS.system: {
          if (data.length < 4 || u32(data, 0) !== 2) return { ok: false, reason: 'Unerlaubte System-Instruktion' };
          if (acc(0) !== owner) return { ok: false, reason: 'System-Transfer nicht von der Bot-Wallet' };
          if (acc(1) !== wsolAta) return { ok: false, reason: 'System-Transfer an fremde Adresse' };
          break;
        }
        case PROGRAMS.ata: {
          if (!(data.length === 0 || data[0] === 0 || data[0] === 1)) return { ok: false, reason: 'Unerlaubte ATA-Instruktion' };
          if (acc(0) !== owner || acc(2) !== owner) return { ok: false, reason: 'Token-Konto für fremden Besitzer' };
          break;
        }
        case PROGRAMS.token:
        case PROGRAMS.token2022: {
          const kind = data[0];
          if (kind === 17) break; // SyncNative
          if (kind === 9) {
            if (acc(1) !== owner || acc(2) !== owner) return { ok: false, reason: 'Close-Account erstattet an fremde Adresse' };
            break;
          }
          return { ok: false, reason: `Unerlaubte Token-Instruktion (${kind ?? '?'})` };
        }
        default:
          break; // Jupiter v6: swap logic, verified by simulation below
      }
    }
    const units = cuLimit ?? 1_400_000n;
    const priorityFeeLamports = (units * cuPrice + 999_999n) / 1_000_000n;
    if (priorityFeeLamports > exp.maxPriorityFeeLamports) {
      return { ok: false, reason: `Priority Fee ${priorityFeeLamports} Lamports über Limit ${exp.maxPriorityFeeLamports}` };
    }

    // ---- simulation with balance deltas
    const watch = [owner, wsolAta, mintAta] as Address[];
    let pre: AccountState[];
    let post: AccountState[];
    try {
      const preRes = await this.rpc.rpc.getMultipleAccounts(watch, { encoding: 'base64', commitment: 'confirmed' }).send();
      pre = preRes.value.map((a) => toState(a as unknown as RawAccount | null));
      const sim = await (this.rpc.rpc as unknown as SimulateRpc)
        .simulateTransaction(Buffer.from(txBytes).toString('base64'), {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: 'confirmed',
          accounts: { encoding: 'base64', addresses: watch },
        })
        .send();
      if (sim.value.err) return { ok: false, reason: `Simulation fehlgeschlagen: ${JSON.stringify(sim.value.err, bigintJson).slice(0, 160)}` };
      post = (sim.value.accounts ?? []).map((a) => toState(a));
    } catch (err) {
      return { ok: false, reason: `Simulation nicht möglich: ${(err as Error).message.slice(0, 120)}` };
    }
    if (post.length !== watch.length) return { ok: false, reason: 'Simulation ohne Kontodaten' };

    const lamports = (s: AccountState[]) => s.reduce((a, x) => a + x.lamports, 0n);
    // wSOL token amount equals its lamports minus rent; counting lamports of all three accounts
    // captures wrapping/unwrapping and ATA rent without double counting.
    const solDelta = lamports(post) - lamports(pre); // negative = SOL left the bot
    const tokenDelta = tokenAmountOf(post[2]!.data) - tokenAmountOf(pre[2]!.data);

    if (exp.side === 'buy') {
      if (-solDelta > exp.maxSolOutLamports) return { ok: false, reason: `Simulation: ${-solDelta} Lamports Abfluss > genehmigt ${exp.maxSolOutLamports}` };
      if (tokenDelta < exp.minTokenIn) return { ok: false, reason: `Simulation: nur ${tokenDelta} Token statt mind. ${exp.minTokenIn}` };
    } else {
      if (-tokenDelta > exp.maxTokenOut) return { ok: false, reason: `Simulation: ${-tokenDelta} Token Abfluss > genehmigt ${exp.maxTokenOut}` };
      if (solDelta < exp.minSolInLamports) return { ok: false, reason: `Simulation: nur ${solDelta} Lamports Zufluss statt mind. ${exp.minSolInLamports}` };
    }
    return { ok: true, priorityFeeLamports, solDelta, tokenDelta, programs: [...programs] };
  }
}

interface RawAccount {
  lamports: bigint | number;
  data: [string, string] | string[];
}
interface SimulateRpc {
  simulateTransaction(
    tx: string,
    cfg: object,
  ): { send(): Promise<{ value: { err: unknown; accounts?: (RawAccount | null)[] | null } }> };
}

function toState(a: RawAccount | null): AccountState {
  if (!a) return { lamports: 0n, data: null };
  const d = Array.isArray(a.data) && typeof a.data[0] === 'string' ? new Uint8Array(Buffer.from(a.data[0], 'base64')) : null;
  return { lamports: BigInt(a.lamports), data: d };
}

const bigintJson = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function bs58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}
