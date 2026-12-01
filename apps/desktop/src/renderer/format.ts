const nf = (opts: Intl.NumberFormatOptions) => new Intl.NumberFormat('de-DE', opts);

const usd = nf({ style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const eur = nf({ style: 'currency', currency: 'EUR', maximumFractionDigits: 2 });
const eurCompact = nf({ style: 'currency', currency: 'EUR', notation: 'compact', maximumFractionDigits: 2 });
const usdSmall = nf({ style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });
const pct = nf({ style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero' });

export const fmtUsd = (v: number | null | undefined) => (v == null ? '–' : usd.format(v));
export const fmtEur = (v: number | null | undefined) => (v == null ? '–' : eur.format(v));
/** Compact for very large values (axis, tiles): 1,2 Mio. € */
export const fmtEurShort = (v: number | null | undefined) =>
  v == null ? '–' : Math.abs(v) >= 1_000_000 ? eurCompact.format(v) : eur.format(v);
export const fmtPct = (v: number | null | undefined) => (v == null ? '–' : pct.format(v / 100));
export const fmtSignedEur = (v: number | null | undefined) =>
  v == null ? '–' : `${v > 0 ? '+' : v < 0 ? '−' : '±'}${fmtEurShort(Math.abs(v))}`;

export function fmtAmount(v: number | null | undefined): string {
  if (v == null) return '–';
  const abs = Math.abs(v);
  if (abs !== 0 && abs < 0.0001) return nf({ maximumSignificantDigits: 3 }).format(v);
  if (abs >= 1_000_000) return nf({ notation: 'compact', maximumFractionDigits: 2 }).format(v);
  return nf({ maximumFractionDigits: abs < 1 ? 6 : 4 }).format(v);
}

export function fmtPrice(v: number | null | undefined): string {
  if (v == null) return '–';
  return v < 1 ? usdSmall.format(v) : usd.format(v);
}

export const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export const fmtDateTime = (unixSec: number) =>
  new Date(unixSec * 1000).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Categorical data slots (fixed order, validated for CVD + contrast on the dark surface). */
export const SERIES = ['#9b6dff', '#0fae7b', '#e2691f', '#e0529c', '#c58e0b'] as const;
export const SERIES_OTHER = '#5d5870';

/** Text color for a label inside a colored fill: near-black on light fills, white on dark. */
export function inkOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  // Pick whichever gives the higher WCAG contrast.
  return (L + 0.05) / 0.05 > 1.05 / (L + 0.05) ? '#0b0a12' : '#ffffff';
}

/** Stable avatar color per symbol (identity only; never encodes data). */
export function avatarColor(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 70% 62%)`;
}

const sol = nf({ maximumFractionDigits: 4, minimumFractionDigits: 2 });
export const fmtSol = (v: number | null | undefined) => (v == null ? '–' : `${sol.format(v)} SOL`);
export const fmtSignedSol = (v: number | null | undefined) =>
  v == null ? '–' : `${v > 0 ? '+' : v < 0 ? '−' : '±'}${sol.format(Math.abs(v))} SOL`;
export function fmtPriceSol(v: number | null | undefined): string {
  if (v == null) return '–';
  return nf({ maximumSignificantDigits: 4 }).format(v);
}
export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '–';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} Min`;
  if (s < 86400) return `${Math.floor(s / 3600)} Std ${Math.floor((s % 3600) / 60)} Min`;
  return `${Math.floor(s / 86400)} T`;
}
export const fmtClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
