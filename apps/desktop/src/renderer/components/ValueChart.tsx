/**
 * Portfolio value over time — single-series area chart (2px line, ~10 % wash),
 * crosshair + tooltip, recessive hairline grid. Single series => no legend; the
 * card title names it.
 */
import { useEffect, useRef, useState } from 'react';
import { AreaSeries, ColorType, createChart, CrosshairMode, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import type { HistoryRange, WalletHistory } from '@memeradar/shared';
import { api } from '../api';
import { fmtDateTime, fmtEur, fmtEurShort, SERIES } from '../format';

const RANGES: { id: HistoryRange; label: string }[] = [
  { id: '24h', label: '24 Std.' },
  { id: '7d', label: '7 Tage' },
  { id: '30d', label: '30 Tage' },
  { id: 'all', label: 'Alles' },
];

export function ValueChart({ updatedAt }: { updatedAt: string | null }) {
  const [range, setRange] = useState<HistoryRange>('24h');
  const [data, setData] = useState<WalletHistory | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; t: number; v: number } | null>(null);

  // Reload whenever the range changes or a new wallet value arrived.
  useEffect(() => {
    let alive = true;
    api
      .mainWalletHistory(range)
      .then((h) => alive && setData(h))
      .catch(() => alive && setData(null));
    return () => {
      alive = false;
    };
  }, [range, updatedAt]);

  const points = (data?.points ?? []).filter((p) => p.eur !== null);
  const enough = points.length >= 2;

  useEffect(() => {
    if (!enough || !box.current) return;
    const chart = createChart(box.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#9a93b5',
        fontFamily: "'Segoe UI', system-ui, sans-serif",
        fontSize: 11,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: '#26223a' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: range === '24h' || range === '7d', secondsVisible: false },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { color: '#3a3356', labelVisible: false },
        horzLine: { color: '#3a3356', labelVisible: false },
      },
      localization: { locale: 'de-DE', priceFormatter: (v: number) => fmtEurShort(v) },
      handleScroll: false,
      handleScale: false,
    });
    const series = chart.addSeries(AreaSeries, {
      lineColor: SERIES[0],
      lineWidth: 2,
      topColor: 'rgba(155, 109, 255, 0.22)',
      bottomColor: 'rgba(155, 109, 255, 0.0)',
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerRadius: 5,
      crosshairMarkerBorderColor: '#15131f',
      crosshairMarkerBorderWidth: 2,
    });
    chart.subscribeCrosshairMove((param) => {
      const d = param.seriesData.get(series) as { value?: number } | undefined;
      if (!param.point || param.time === undefined || d?.value === undefined) return setTip(null);
      setTip({ x: param.point.x, y: param.point.y, t: Number(param.time), v: d.value });
    });
    chartRef.current = chart;
    seriesRef.current = series;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [enough, range]);

  useEffect(() => {
    if (!seriesRef.current || !enough) return;
    seriesRef.current.setData(points.map((p) => ({ time: p.t as UTCTimestamp, value: p.eur! })));
    chartRef.current?.timeScale().fitContent();
  }, [data, enough]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <div className="card-head">
        <h2>📈 Wertverlauf (EUR)</h2>
        <div className="seg" role="tablist" aria-label="Zeitraum">
          {RANGES.map((r) => (
            <button key={r.id} className={range === r.id ? 'on' : ''} onClick={() => setRange(r.id)} role="tab" aria-selected={range === r.id}>
              {r.label}
            </button>
          ))}
        </div>
      </div>
      <div className="chart-box">
        {enough ? (
          <>
            <div ref={box} style={{ position: 'absolute', inset: 0 }} aria-label="Wertverlauf der Hauptwallet" />
            {tip && (
              <div className="chart-tip" style={{ left: Math.min(tip.x + 12, (box.current?.clientWidth ?? 400) - 150), top: Math.max(tip.y - 46, 0) }}>
                <div className="faint">{fmtDateTime(tip.t)}</div>
                <strong>{fmtEur(tip.v)}</strong>
              </div>
            )}
          </>
        ) : (
          <div className="chart-empty">
            <div className="big">🛰️</div>
            <strong>Verlauf wird aufgezeichnet</strong>
            <span className="small">Jede Minute ein Messpunkt, solange MemeRadar läuft. Der Chart erscheint ab zwei Punkten.</span>
          </div>
        )}
      </div>
      <div className="small faint" style={{ marginTop: 6 }}>
        Aufgezeichnete Gesamtwerte (Preise × Bestand). Ein- und Auszahlungen verändern den Verlauf mit.
      </div>
    </div>
  );
}
