/**
 * Hard filters. Pure functions: Features + config -> results.
 *
 * Policy for missing data ("unknown"):
 * - Core safety data (authorities, liquidity, holder concentration, exit test)
 *   missing => FAIL (conservative).
 * - Optional data from a single source (RugCheck insiders, LP lock, extensions on
 *   classic SPL tokens) missing => SKIP (shown in the UI as "nicht geprüft").
 */
import type { FilterResult } from '@memeradar/shared';
import type { Features } from './features.js';
import type { StrategyConfig } from './strategy.js';

const fmt = (v: number | null, d = 1) => (v === null ? '?' : v.toFixed(d));

type Stage = 'cheap' | 'deep' | 'quote';

interface FilterDef {
  id: string;
  label: string;
  stage: Stage;
  run(f: Features, c: StrategyConfig['filters']): Omit<FilterResult, 'id' | 'label'>;
}

const pass = (detail: string) => ({ status: 'pass' as const, detail });
const fail = (detail: string) => ({ status: 'fail' as const, detail });
const skip = (detail: string) => ({ status: 'skip' as const, detail });

export const FILTERS: FilterDef[] = [
  {
    id: 'blacklist',
    label: 'Creator/Token nicht auf Blacklist',
    stage: 'cheap',
    run: (f) => (f.blacklisted ? fail('Auf der Blacklist') : f.rugged ? fail('Als Rug markiert (RugCheck)') : pass('ok')),
  },
  {
    id: 'authorities',
    label: 'Mint- & Freeze-Authority entzogen',
    stage: 'cheap',
    run: (f) => {
      if (f.mintAuthorityDisabled === null || f.freezeAuthorityDisabled === null) return fail('Unbekannt');
      if (!f.mintAuthorityDisabled) return fail('Mint-Authority aktiv');
      if (!f.freezeAuthorityDisabled) return fail('Freeze-Authority aktiv');
      return pass('beide entzogen');
    },
  },
  {
    id: 'liquidity',
    label: 'Mindest-Liquidität',
    stage: 'cheap',
    run: (f, c) =>
      f.liquidityUsd === null
        ? fail('Unbekannt')
        : f.liquidityUsd >= c.minLiquidityUsd
          ? pass(`${Math.round(f.liquidityUsd).toLocaleString('de-DE')} $`)
          : fail(`${Math.round(f.liquidityUsd).toLocaleString('de-DE')} $ < ${c.minLiquidityUsd.toLocaleString('de-DE')} $`),
  },
  {
    id: 'parabolic',
    label: 'Kein parabolischer Pump',
    stage: 'cheap',
    run: (f, c) => {
      if (f.priceChange5mPct !== null && f.priceChange5mPct > c.maxPriceChange5mPct) {
        return fail(`+${fmt(f.priceChange5mPct, 0)} % in 5 Min`);
      }
      if (f.riseSinceSeenPct !== null && f.riseSinceSeenPct > c.maxRiseSinceSeenPct) {
        return fail(`+${fmt(f.riseSinceSeenPct, 0)} % seit Entdeckung`);
      }
      return pass(`5 Min: ${fmt(f.priceChange5mPct, 0)} %`);
    },
  },
  {
    id: 'fastGraduation',
    label: 'Keine Bundle-Graduation',
    stage: 'cheap',
    run: (f, c) => {
      if (f.graduationMin === null) return skip('Graduationszeit unbekannt');
      if (f.graduationMin < c.fastGraduationMin && (f.traders5m ?? 0) < c.fastGraduationMinTraders) {
        return fail(`Graduation in ${fmt(f.graduationMin)} Min mit nur ${f.traders5m ?? '?'} Tradern`);
      }
      return pass(`Graduation nach ${fmt(f.graduationMin)} Min`);
    },
  },
  {
    id: 'top10',
    label: 'Top-10-Holder (ohne Pool)',
    stage: 'deep',
    run: (f, c) =>
      f.top10Pct === null ? fail('Unbekannt') : f.top10Pct <= c.maxTop10Pct ? pass(`${fmt(f.top10Pct)} %`) : fail(`${fmt(f.top10Pct)} % > ${c.maxTop10Pct} %`),
  },
  {
    id: 'dev',
    label: 'Dev-Anteil',
    stage: 'deep',
    run: (f, c) =>
      f.devPct === null ? skip('Unbekannt') : f.devPct <= c.maxDevPct ? pass(`${fmt(f.devPct, 2)} %`) : fail(`${fmt(f.devPct)} % > ${c.maxDevPct} %`),
  },
  {
    id: 'insiders',
    label: 'Insider-/Bundle-Cluster',
    stage: 'deep',
    run: (f, c) =>
      f.insiderPct === null
        ? skip('Keine RugCheck-Daten')
        : f.insiderPct < c.maxInsiderPct
          ? pass(`${fmt(f.insiderPct)} %`)
          : fail(`${fmt(f.insiderPct)} % ≥ ${c.maxInsiderPct} %`),
  },
  {
    id: 'extensions',
    label: 'Keine gefährlichen Token-2022-Extensions',
    stage: 'deep',
    run: (f) => {
      if (f.dangerousExtensions === null) {
        return f.tokenProgram && !f.tokenProgram.startsWith('Tokenkeg') ? fail('Token-2022 ohne Prüfdaten') : skip('Unbekannt');
      }
      return f.dangerousExtensions ? fail('Transfer-Fee/Hook/Delegate gefunden') : pass('keine');
    },
  },
  {
    id: 'lp',
    label: 'LP verbrannt/gelockt',
    stage: 'deep',
    run: (f, c) => {
      if (f.dexId === 'pumpswap' || f.dexId === 'pumpfun') return pass('Protokoll-Pool (Pump)');
      if (f.lpLockedPct === null) return skip('Unbekannt');
      return f.lpLockedPct >= c.minLpLockedPct ? pass(`${fmt(f.lpLockedPct, 0)} %`) : fail(`${fmt(f.lpLockedPct, 0)} % < ${c.minLpLockedPct} %`);
    },
  },
  {
    id: 'rugcheck',
    label: 'RugCheck-Score',
    stage: 'deep',
    run: (f, c) => {
      if (f.rugScore === null) return skip('RugCheck nicht verfügbar');
      if (f.rugDanger) return fail(`Gefahr-Risiko gemeldet (Score ${fmt(f.rugScore, 0)})`);
      return f.rugScore <= c.maxRugScore ? pass(`${fmt(f.rugScore, 0)}/100`) : fail(`${fmt(f.rugScore, 0)} > ${c.maxRugScore}`);
    },
  },
  {
    id: 'exitTest',
    label: 'Verkaufs-Test (Exit-Quote)',
    stage: 'quote',
    run: (f, c) => {
      if (f.sellQuoteOk === false) return fail('Keine Verkaufs-Route (Honeypot-Verdacht)');
      if (f.sellImpactPct === null || f.roundTripLossPct === null) return fail('Unbekannt');
      if (f.sellImpactPct > c.maxSellImpactPct) return fail(`Price Impact ${fmt(f.sellImpactPct)} % > ${c.maxSellImpactPct} %`);
      if (f.roundTripLossPct > c.maxRoundTripLossPct) return fail(`Roundtrip −${fmt(f.roundTripLossPct)} % > ${c.maxRoundTripLossPct} %`);
      return pass(`Impact ${fmt(f.sellImpactPct)} %, Roundtrip −${fmt(f.roundTripLossPct)} %`);
    },
  },
];

export function runFilters(f: Features, cfg: StrategyConfig, stages: Stage[]): FilterResult[] {
  return FILTERS.filter((d) => stages.includes(d.stage)).map((d) => ({ id: d.id, label: d.label, ...d.run(f, cfg.filters) }));
}

export const firstFailure = (results: FilterResult[]): FilterResult | undefined => results.find((r) => r.status === 'fail');
