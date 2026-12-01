/**
 * Feature extraction: turns raw adapter data (Jupiter Tokens V2, DexScreener,
 * RugCheck, quotes, own observations) into one flat, serializable record.
 * Unknown values are `null` – filters/score decide how to treat them.
 */
import type { DexPair } from '../market/dexscreener.js';
import type { TokenInfo } from '../market/jupiter.js';
import type { RugReport } from '../market/rugcheck.js';

export interface Features {
  mint: string;
  symbol: string | null;
  name: string | null;
  launchpad: string | null;
  tokenProgram: string | null;
  ageMin: number | null;
  sinceGraduationMin: number | null;
  graduationMin: number | null;
  mintAuthorityDisabled: boolean | null;
  freezeAuthorityDisabled: boolean | null;
  dangerousExtensions: boolean | null;
  top10Pct: number | null;
  devPct: number | null;
  insiderPct: number | null;
  insiderNetworks: number | null;
  devMints: number | null;
  devMigrations: number | null;
  rugged: boolean | null;
  blacklisted: boolean;
  rugScore: number | null;
  rugDanger: boolean | null;
  lpLockedPct: number | null;
  dexId: string | null;
  pairAddress: string | null;
  liquidityUsd: number | null;
  liquiditySol: number | null;
  tokenReserve: number | null;
  priceSol: number | null;
  priceUsd: number | null;
  mcapUsd: number | null;
  buys5m: number | null;
  sells5m: number | null;
  traders5m: number | null;
  netBuyers5m: number | null;
  organicBuyers5m: number | null;
  organicScore: number | null;
  holderCount: number | null;
  holderChange5mPct: number | null;
  volumeChange5mPct: number | null;
  priceChange5mPct: number | null;
  priceChange1hPct: number | null;
  riseSinceSeenPct: number | null;
  buyImpactPct: number | null;
  sellImpactPct: number | null;
  roundTripLossPct: number | null;
  sellQuoteOk: boolean | null;
}

export interface QuoteCheck {
  /** Price impact of the buy (percent, positive number). */
  buyImpactPct: number;
  sellImpactPct: number;
  /** Loss if bought and immediately sold again, incl. all fees (percent, positive = loss). */
  roundTripLossPct: number;
  feeBps: number;
}

const minutesBetween = (a: string | null | undefined, b: number): number | null => {
  if (!a) return null;
  const t = Date.parse(a);
  return Number.isFinite(t) ? (b - t) / 60_000 : null;
};

const DANGEROUS_EXT = /(transfer.?fee|permanent.?delegate|transfer.?hook|non.?transferable|default.?account.?state|confidential)/i;

export function buildFeatures(input: {
  mint: string;
  now: number;
  token?: TokenInfo | undefined;
  pair?: DexPair | undefined;
  rug?: RugReport | undefined;
  quote?: QuoteCheck | undefined;
  quoteFailed?: boolean;
  firstSeenPriceSol?: number | null;
  blacklisted?: boolean;
}): Features {
  const { token, pair, rug, quote, now } = input;
  const audit = token?.audit ?? null;
  const stats = (token?.stats5m ?? null) as Record<string, number | undefined> | null;
  const createdAt = token?.createdAt ?? (pair?.pairCreatedAt ? new Date(pair.pairCreatedAt).toISOString() : null);
  const graduatedAt = token?.graduatedAt ?? null;

  // Top-10 excluding pool / AMM accounts (RugCheck lists markets with their accounts).
  let top10Pct: number | null = null;
  let insiderPct: number | null = null;
  if (rug?.topHolders) {
    const poolAccounts = new Set<string>();
    for (const m of rug.markets ?? []) {
      for (const k of [m.pubkey, m.liquidityA, m.liquidityB]) if (k) poolAccounts.add(k);
    }
    const holders = rug.topHolders.filter((h) => !poolAccounts.has(h.address) && !poolAccounts.has(h.owner ?? ''));
    top10Pct = holders.slice(0, 10).reduce((s, h) => s + (h.pct ?? 0), 0);
    insiderPct = holders.filter((h) => h.insider).reduce((s, h) => s + (h.pct ?? 0), 0);
  } else if (typeof audit?.topHoldersPercentage === 'number') {
    top10Pct = audit.topHoldersPercentage;
  }

  let devPct: number | null = null;
  if (rug && typeof rug.creatorBalance === 'number' && rug.token?.supply) {
    // Both values are raw base units (verified against Jupiter devBalancePercentage).
    const supply = Number(rug.token.supply);
    devPct = supply > 0 ? (rug.creatorBalance / supply) * 100 : null;
  } else if (typeof audit?.devBalancePercentage === 'number') {
    devPct = audit.devBalancePercentage;
  }

  let dangerousExtensions: boolean | null = null;
  if (rug) {
    const ext = JSON.stringify(rug.token_extensions ?? '') + JSON.stringify(rug.transferFee ?? '');
    const fee = (rug.transferFee as { pct?: number } | null | undefined)?.pct ?? 0;
    dangerousExtensions = fee > 0 || DANGEROUS_EXT.test(ext.replace(/"pct":0/g, ''));
  } else if (token?.tokenProgram && !token.tokenProgram.startsWith('Tokenkeg')) {
    dangerousExtensions = null; // Token-2022 without RugCheck data: unknown
  } else if (token?.tokenProgram) {
    dangerousExtensions = false; // classic SPL token has no extensions
  }

  const mintOff = rug ? rug.mintAuthority === null : (audit?.mintAuthorityDisabled ?? null);
  const freezeOff = rug ? rug.freezeAuthority === null : (audit?.freezeAuthorityDisabled ?? null);
  const lpLockedPct = rug?.markets?.length
    ? Math.max(...rug.markets.map((m) => m.lp?.lpLockedPct ?? 0))
    : null;
  const priceSol = pair?.priceNative ? Number(pair.priceNative) : null;

  return {
    mint: input.mint,
    symbol: token?.symbol ?? pair?.baseToken?.symbol ?? null,
    name: token?.name ?? pair?.baseToken?.name ?? null,
    launchpad: token?.launchpad ?? null,
    tokenProgram: token?.tokenProgram ?? null,
    ageMin: minutesBetween(createdAt, now),
    sinceGraduationMin: minutesBetween(graduatedAt, now),
    graduationMin: createdAt && graduatedAt ? (Date.parse(graduatedAt) - Date.parse(createdAt)) / 60_000 : null,
    mintAuthorityDisabled: mintOff,
    freezeAuthorityDisabled: freezeOff,
    dangerousExtensions,
    top10Pct,
    devPct,
    insiderPct,
    insiderNetworks: typeof rug?.insiderNetworks === 'number' ? rug.insiderNetworks : Array.isArray(rug?.insiderNetworks) ? rug.insiderNetworks.length : null,
    devMints: typeof audit?.devMints === 'number' ? audit.devMints : null,
    devMigrations: typeof audit?.devMigrations === 'number' ? audit.devMigrations : null,
    rugged: rug ? Boolean(rug.rugged) : null,
    blacklisted: input.blacklisted ?? false,
    rugScore: typeof rug?.score_normalised === 'number' ? rug.score_normalised : null,
    rugDanger: rug ? (rug.risks ?? []).some((r) => r.level === 'danger') : null,
    lpLockedPct,
    dexId: pair?.dexId ?? null,
    pairAddress: pair?.pairAddress ?? null,
    liquidityUsd: pair?.liquidity?.usd ?? (typeof token?.liquidity === 'number' ? token.liquidity : null),
    liquiditySol: pair?.liquidity?.quote ?? null,
    tokenReserve: pair?.liquidity?.base ?? null,
    priceSol,
    priceUsd: pair?.priceUsd ? Number(pair.priceUsd) : (token?.usdPrice ?? null),
    mcapUsd: pair?.marketCap ?? token?.mcap ?? null,
    buys5m: pair?.txns?.m5?.buys ?? stats?.numBuys ?? null,
    sells5m: pair?.txns?.m5?.sells ?? stats?.numSells ?? null,
    traders5m: stats?.numTraders ?? null,
    netBuyers5m: stats?.numNetBuyers ?? null,
    organicBuyers5m: stats?.numOrganicBuyers ?? null,
    organicScore: typeof token?.organicScore === 'number' ? token.organicScore : null,
    holderCount: typeof token?.holderCount === 'number' ? token.holderCount : null,
    holderChange5mPct: stats?.holderChange ?? null,
    volumeChange5mPct: stats?.volumeChange ?? null,
    priceChange5mPct: pair?.priceChange?.m5 ?? stats?.priceChange ?? null,
    priceChange1hPct: pair?.priceChange?.h1 ?? null,
    riseSinceSeenPct:
      priceSol !== null && input.firstSeenPriceSol ? (priceSol / input.firstSeenPriceSol - 1) * 100 : null,
    buyImpactPct: quote?.buyImpactPct ?? null,
    sellImpactPct: quote?.sellImpactPct ?? null,
    roundTripLossPct: quote?.roundTripLossPct ?? null,
    sellQuoteOk: quote ? true : input.quoteFailed ? false : null,
  };
}
