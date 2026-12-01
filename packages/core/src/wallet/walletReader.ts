/**
 * Read-only wallet overview: SOL + SPL/Token-2022 balances with USD/EUR value.
 * Needs only a PUBLIC address; no keys involved.
 */
import { address } from '@solana/kit';
import type { TokenHolding, WalletOverview } from '@memeradar/shared';
import { z } from 'zod';
import type { Logger } from '../infra/logger.js';
import { Priority } from '../infra/rateLimiter.js';
import type { FxService } from '../market/fx.js';
import type { JupiterDataClient, PriceInfo, TokenInfo } from '../market/jupiter.js';
import type { RpcPool } from '../solana/rpcPool.js';
import type { TokenMetaRepo } from '../store/repos.js';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const LAMPORTS_PER_SOL = 1_000_000_000;
const META_MAX_AGE_MS = 24 * 3600_000;
/** Upper bound of tokens that get priced/enriched per refresh (spam-heavy wallets). */
export const MAX_ENRICHED_TOKENS = 300;

const ParsedTokenAccountSchema = z.object({
  account: z.object({
    data: z.object({
      parsed: z.object({
        info: z.object({
          mint: z.string(),
          tokenAmount: z.object({
            amount: z.string(),
            decimals: z.number().int(),
          }),
        }),
      }),
    }),
  }),
});

/** Converts a raw integer amount string to a float without going through Number(raw) overflow. */
export function rawToUi(raw: string, decimals: number): number {
  if (decimals === 0) return Number(raw);
  const padded = raw.padStart(decimals + 1, '0');
  const int = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals);
  return Number(`${int}.${frac}`);
}

/**
 * Value change over 24 h if the CURRENT holdings had been held all day:
 * previous value = value / (1 + pct/100). Positions without 24 h data are
 * treated as unchanged. Returns nulls if no position has data.
 */
export function change24hAtCurrentHoldings(items: { value: number | null; pct: number | null }[]): {
  usd: number | null;
  pct: number | null;
} {
  let now = 0;
  let before = 0;
  let any = false;
  for (const { value, pct } of items) {
    if (value === null) continue;
    now += value;
    if (pct === null) {
      before += value;
    } else {
      any = true;
      before += value / (1 + pct / 100);
    }
  }
  if (!any || before <= 0) return { usd: null, pct: null };
  return { usd: now - before, pct: ((now - before) / before) * 100 };
}

export interface WalletReaderDeps {
  rpc: RpcPool;
  jupiter: JupiterDataClient;
  fx: FxService;
  tokenMeta: TokenMetaRepo;
  logger: Logger;
  isPublicRpc: () => boolean;
  now?: () => Date;
}

export class WalletReader {
  constructor(private readonly deps: WalletReaderDeps) {}

  async overview(owner: string): Promise<WalletOverview> {
    const { rpc, logger } = this.deps;
    const now = this.deps.now ?? (() => new Date());
    const warnings: string[] = [];
    const ownerAddr = address(owner);

    const [balance, splAccounts, t22Accounts] = await Promise.all([
      rpc.rpc.getBalance(ownerAddr, { commitment: 'confirmed' }).send(),
      rpc.rpc
        .getTokenAccountsByOwner(ownerAddr, { programId: address(TOKEN_PROGRAM) }, { encoding: 'jsonParsed', commitment: 'confirmed' })
        .send(),
      rpc.rpc
        .getTokenAccountsByOwner(ownerAddr, { programId: address(TOKEN_2022_PROGRAM) }, { encoding: 'jsonParsed', commitment: 'confirmed' })
        .send(),
    ]);

    // Aggregate per mint (a wallet can hold several accounts for one mint).
    const holdings = new Map<string, { raw: bigint; decimals: number; program: TokenHolding['tokenProgram'] }>();
    const collect = (list: unknown[], program: TokenHolding['tokenProgram']) => {
      for (const item of list) {
        const parsed = ParsedTokenAccountSchema.safeParse(item);
        if (!parsed.success) continue;
        const { mint, tokenAmount } = parsed.data.account.data.parsed.info;
        const raw = BigInt(tokenAmount.amount);
        if (raw === 0n) continue;
        const prev = holdings.get(mint);
        holdings.set(mint, { raw: (prev?.raw ?? 0n) + raw, decimals: tokenAmount.decimals, program });
      }
    };
    collect(splAccounts.value as unknown[], 'spl-token');
    collect(t22Accounts.value as unknown[], 'token-2022');

    // NFTs (0 decimals, amount 1) are hidden; they are not tradable memecoins.
    let nftCount = 0;
    for (const [mint, h] of holdings) {
      if (h.decimals === 0 && h.raw === 1n) {
        holdings.delete(mint);
        nftCount++;
      }
    }
    if (nftCount > 0) warnings.push(`${nftCount} NFT(s) ausgeblendet.`);

    const mints = [...holdings.keys()];
    // Previously known (cached) tokens first, so a spam-heavy wallet keeps pricing the same ones.
    const known = this.deps.tokenMeta.getMany(mints);
    const enriched = [...mints]
      .sort((a, b) => Number(known.has(b)) - Number(known.has(a)))
      .slice(0, MAX_ENRICHED_TOKENS);
    if (mints.length > MAX_ENRICHED_TOKENS) {
      warnings.push(
        `Wallet enthält ${mints.length} Tokens; nur ${MAX_ENRICHED_TOKENS} werden bewertet und angezeigt.`,
      );
    }

    const [prices, fx, meta] = await Promise.all([
      this.deps.jupiter.prices([WSOL_MINT, ...enriched], Priority.Background).catch((err: unknown) => {
        logger.warn('price lookup failed', { err });
        warnings.push('Preise derzeit nicht verfügbar (Jupiter).');
        return new Map<string, PriceInfo>();
      }),
      this.deps.fx.usdPerEur(),
      this.metadata(enriched, warnings),
    ]);

    if (!fx) warnings.push('EUR-Kurs nicht verfügbar (EZB).');
    else if (now().getTime() - Date.parse(fx.date) > 5 * 24 * 3600_000) {
      warnings.push(`EUR-Kurs veraltet (Stand ${fx.date}).`);
    }
    if (this.deps.isPublicRpc()) {
      warnings.push('Öffentlicher Solana-RPC aktiv (langsam, limitiert). Bitte eigene RPC-URL hinterlegen.');
    }

    const usdPerEur = fx?.rate ?? null;
    const toEur = (usd: number | null) => (usd === null || usdPerEur === null ? null : usd / usdPerEur);
    const solPrice = prices.get(WSOL_MINT);
    const solUsd = solPrice?.usdPrice ?? null;
    const lamports = balance.value;
    const solUi = Number(lamports) / LAMPORTS_PER_SOL;
    const solUsdValue = solUsd === null ? null : solUi * solUsd;

    const tokens: TokenHolding[] = enriched.map((mint) => {
      const h = holdings.get(mint)!;
      const m = meta.get(mint);
      const uiAmount = rawToUi(h.raw.toString(), h.decimals);
      const p = prices.get(mint);
      const usdPrice = p?.usdPrice ?? null;
      const usdValue = usdPrice === null ? null : uiAmount * usdPrice;
      return {
        mint,
        symbol: m?.symbol ?? null,
        name: m?.name ?? null,
        amountRaw: h.raw.toString(),
        decimals: h.decimals,
        uiAmount,
        tokenProgram: h.program,
        usdPrice,
        usdValue,
        eurValue: toEur(usdValue),
        change24hPct: p?.change24hPct ?? null,
        verified: m?.verified ?? null,
      };
    });
    tokens.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));

    const unpriced = tokens.filter((t) => t.usdValue === null).length;
    if (unpriced > 0) warnings.push(`${unpriced} Token ohne verlässlichen Preis (nicht im Gesamtwert enthalten).`);

    const totalUsd = solUsdValue === null ? null : solUsdValue + tokens.reduce((s, t) => s + (t.usdValue ?? 0), 0);
    const change24h = change24hAtCurrentHoldings([
      { value: solUsdValue, pct: solPrice?.change24hPct ?? null },
      ...tokens.map((t) => ({ value: t.usdValue, pct: t.change24hPct })),
    ]);

    return {
      address: owner,
      sol: {
        lamports: lamports.toString(),
        ui: solUi,
        usdValue: solUsdValue,
        eurValue: toEur(solUsdValue),
        change24hPct: solPrice?.change24hPct ?? null,
      },
      tokens,
      totals: { usd: totalUsd, eur: toEur(totalUsd) },
      change24h,
      prices: { solUsd, usdPerEur, fxDate: fx?.date ?? null },
      rpcEndpoint: rpc.lastUsed,
      updatedAt: now().toISOString(),
      warnings,
    };
  }

  /** Token metadata from cache (24 h), missing entries from Jupiter Tokens API. */
  private async metadata(mints: string[], warnings: string[]): Promise<Map<string, { symbol: string | null; name: string | null; verified: boolean | null }>> {
    const nowMs = (this.deps.now ?? (() => new Date()))().getTime();
    const cached = this.deps.tokenMeta.getMany(mints);
    const missing = mints.filter((m) => {
      const c = cached.get(m);
      return !c || nowMs - Date.parse(c.fetchedAt) > META_MAX_AGE_MS;
    });
    if (missing.length > 0) {
      let infos: TokenInfo[] = [];
      let lookupOk = true;
      try {
        infos = await this.deps.jupiter.tokens(missing, Priority.Background);
      } catch (err) {
        lookupOk = false;
        this.deps.logger.warn('token metadata lookup failed', { err });
        warnings.push('Token-Namen derzeit nicht verfügbar.');
      }
      const fetchedAt = new Date(nowMs).toISOString();
      if (lookupOk) {
        // Negative cache: tokens unknown to Jupiter are not re-requested for 24 h.
        const returned = new Set(infos.map((i) => i.id));
        for (const mint of missing) {
          if (returned.has(mint)) continue;
          const entry = { mint, symbol: null, name: null, decimals: null, verified: null, tokenProgram: null, fetchedAt };
          this.deps.tokenMeta.upsert(entry);
          cached.set(mint, entry);
        }
      }
      for (const info of infos) {
        const entry = {
          mint: info.id,
          symbol: info.symbol ?? null,
          name: info.name ?? null,
          decimals: info.decimals,
          verified: info.isVerified ?? null,
          tokenProgram: info.tokenProgram ?? null,
          fetchedAt,
        };
        this.deps.tokenMeta.upsert(entry);
        cached.set(info.id, entry);
      }
    }
    return cached;
  }
}
