const nf = (opts: Intl.NumberFormatOptions) => new Intl.NumberFormat('de-DE', opts);

const usd = nf({ style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const eur = nf({ style: 'currency', currency: 'EUR', maximumFractionDigits: 2 });

export const fmtUsd = (v: number | null | undefined) => (v == null ? '–' : usd.format(v));
export const fmtEur = (v: number | null | undefined) => (v == null ? '–' : eur.format(v));

export function fmtAmount(v: number | null | undefined): string {
  if (v == null) return '–';
  const abs = Math.abs(v);
  if (abs !== 0 && abs < 0.0001) return nf({ maximumSignificantDigits: 3 }).format(v);
  if (abs >= 1_000_000) return nf({ notation: 'compact', maximumFractionDigits: 2 }).format(v);
  return nf({ maximumFractionDigits: abs < 1 ? 6 : 4 }).format(v);
}

const usdSmall = nf({ style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });

export function fmtPrice(v: number | null | undefined): string {
  if (v == null) return '–';
  return v < 1 ? usdSmall.format(v) : usd.format(v);
}

export const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
