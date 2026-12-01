/**
 * Candlestick chart (price in SOL) with buy/sell markers and the open
 * position's entry / stop / TP1 lines (direct-labelled on the price axis).
 * Refreshes every 15 s while visible.
 */
import { useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartData, ChartTf } from '@memeradar/shared';
import { api } from '../api';
import { fmtDateTime, fmtPriceSol } from '../format';

const UP = '#53c556';
const DOWN = '#ff7a7a';
const TFS: { id: ChartTf; label: string }[] = [
  { id: '1', label: '1 Min' },
  { id: '5', label: '5 Min' },
  { id: '15', label: '15 Min' },
];

export function CandleChart({ mint }: { mint: string }) {
  const [tf, setTf] = useState<ChartTf>('1');
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; t: number; o: number; h: number; l: number; c: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const lines = useRef<IPriceLine[]>([]);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .tokenChart(mint, tf)
        .then((d) => {
          if (!alive) return;
          setData(d);
          setError(null);
        })
        .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : 'Chart nicht verfügbar'));
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [mint, tf]);

  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#9a93b5', fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: '#26223a' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: '#3a3356' }, horzLine: { color: '#3a3356' } },
      localization: { locale: 'de-DE', priceFormatter: (v: number) => fmtPriceSol(v) },
    });
    const s = c.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
      priceFormat: { type: 'price', precision: 12, minMove: 1e-12 },
    });
    markers.current = createSeriesMarkers(s, []);
    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(s) as { open?: number; high?: number; low?: number; close?: number } | undefined;
      if (!p.point || p.time === undefined || d?.open === undefined) return setTip(null);
      setTip({ x: p.point.x, y: p.point.y, t: Number(p.time), o: d.open, h: d.high!, l: d.low!, c: d.close! });
    });
    chart.current = c;
    series.current = s;
    return () => {
      c.remove();
      chart.current = null;
      series.current = null;
      markers.current = null;
      lines.current = [];
    };
  }, []);

  useEffect(() => {
    const s = series.current;
    if (!s || !data) return;
    s.setData(data.candles.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
    markers.current?.setMarkers(
      data.markers.map((m) => ({
        time: m.t as UTCTimestamp,
        position: m.side === 'buy' ? 'belowBar' : 'aboveBar',
        shape: m.side === 'buy' ? 'arrowUp' : 'arrowDown',
        color: m.side === 'buy' ? '#14f195' : '#ff8fb1',
        text: m.label,
        size: 1.2,
      })),
    );
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    if (data.levels) {
      const add = (price: number, color: string, title: string, style: LineStyle) =>
        lines.current.push(s.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));
      add(data.levels.entryPriceSol, '#9a93b5', 'Einstieg', LineStyle.Dashed);
      add(data.levels.stopPriceSol, DOWN, 'Stop', LineStyle.Solid);
      if (data.levels.tp1PriceSol) add(data.levels.tp1PriceSol, UP, 'TP1', LineStyle.Solid);
    }
  }, [data]);

  useEffect(() => {
    chart.current?.timeScale().fitContent();
  }, [tf, data?.candles.length]);

  return (
    <div>
      <div className="card-head">
        <h2>🕯️ Chart (Preis in SOL)</h2>
        <div className="row gap">
          {data && <span className="small faint">{data.sources.join(' + ') || 'keine Daten'}</span>}
          <div className="seg">
            {TFS.map((t) => (
              <button key={t.id} className={tf === t.id ? 'on' : ''} onClick={() => setTf(t.id)}>{t.label}</button>
            ))}
          </div>
        </div>
      </div>
      <div className="chart-box tall">
        <div ref={box} style={{ position: 'absolute', inset: 0 }} aria-label="Candlestick-Chart" />
        {tip && (
          <div className="chart-tip" style={{ left: Math.min(tip.x + 14, (box.current?.clientWidth ?? 500) - 190), top: Math.max(tip.y - 80, 0) }}>
            <div className="faint">{fmtDateTime(tip.t)}</div>
            <div>O {fmtPriceSol(tip.o)} · H {fmtPriceSol(tip.h)}</div>
            <div>L {fmtPriceSol(tip.l)} · C <strong>{fmtPriceSol(tip.c)}</strong></div>
          </div>
        )}
        {data && data.candles.length === 0 && (
          <div className="chart-empty overlay">
            <div className="big">🕯️</div>
            <strong>Noch keine Kerzen</strong>
            <span className="small">{data.note ?? 'Kursdaten werden gesammelt.'}</span>
          </div>
        )}
      </div>
      {(error || data?.note) && <div className="small faint" style={{ marginTop: 6 }}>{error ?? data?.note}</div>}
      <div className="legend-inline small muted">
        <span><i style={{ background: '#14f195' }} /> Kauf</span>
        <span><i style={{ background: '#ff8fb1' }} /> Verkauf</span>
        {data?.levels && (
          <>
            <span><i style={{ background: '#9a93b5' }} /> Einstieg</span>
            <span><i style={{ background: DOWN }} /> Stop</span>
            <span><i style={{ background: UP }} /> TP1</span>
          </>
        )}
      </div>
    </div>
  );
}
