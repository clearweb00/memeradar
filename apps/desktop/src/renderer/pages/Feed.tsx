import { useMemo, useState } from 'react';
import type { FeedEvent, TradeEvent } from '@memeradar/shared';
import type { LiveState } from '../api';
import { Delta, TokenAvatar } from '../components/Widgets';
import { fmtClock, fmtSol } from '../format';

type Item =
  | { kind: 'trade'; ts: string; key: string; trade: TradeEvent }
  | { kind: 'event'; ts: string; key: string; event: FeedEvent };

type Filter = 'all' | 'trades' | 'system';

const EVENT_ICON: Record<string, string> = {
  'bot.start': '🚀',
  'bot.pause': '⏸',
  'bot.stop': '⏹',
  halt: '⛔',
  failures: '⚠️',
};

export function FeedPage({ live, openToken }: { live: LiveState; openToken: (mint: string) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const items = useMemo<Item[]>(() => {
    const trades: Item[] = live.trades.map((t) => ({ kind: 'trade', ts: t.ts, key: `t${t.id}`, trade: t }));
    // buy/sell events duplicate the trades -> only system events from the log
    const events: Item[] = live.events
      .filter((e) => e.type !== 'buy' && e.type !== 'sell')
      .map((e) => ({ kind: 'event', ts: e.ts, key: `e${e.id}`, event: e }));
    const all = [...trades, ...events].sort((a, b) => b.ts.localeCompare(a.ts));
    return all.filter((i) => filter === 'all' || (filter === 'trades' ? i.kind === 'trade' : i.kind === 'event')).slice(0, 300);
  }, [live.trades, live.events, filter]);
  const nameOf = (id: string | null) => live.bot?.strategies.find((s) => s.id === id)?.name ?? id ?? '';

  return (
    <div className="stack">
      <section className="card row between">
        <div className="seg">
          <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>Alles</button>
          <button className={filter === 'trades' ? 'on' : ''} onClick={() => setFilter('trades')}>💸 Trades</button>
          <button className={filter === 'system' ? 'on' : ''} onClick={() => setFilter('system')}>🛰️ System</button>
        </div>
        <span className="small faint">Live · 📄 Paper-Trades haben keine Transaktion – der Link führt zum Token auf Solscan.</span>
      </section>
      <section className="card">
        {items.length === 0 ? (
          <p className="muted">Noch nichts passiert. Starte den Bot im Dashboard. 🐸</p>
        ) : (
          <div className="feed">
            {items.map((i) =>
              i.kind === 'trade' ? (
                <div key={i.key} className={`feed-item ${i.trade.side}`}>
                  <span className="feed-time">{fmtClock(i.ts)}</span>
                  <button className="link" onClick={() => openToken(i.trade.mint)}>
                    <TokenAvatar symbol={i.trade.symbol ?? i.trade.mint.slice(0, 4)} />
                  </button>
                  <div className="feed-main">
                    <div className="feed-title">
                      {i.trade.side === 'buy' ? '🟢 Bought' : '🔴 Sold'}{' '}
                      <button className="link" onClick={() => openToken(i.trade.mint)}><strong>${i.trade.symbol ?? i.trade.mint.slice(0, 4)}</strong></button>
                      {' – '}
                      {i.trade.side === 'buy' ? fmtSol(i.trade.solAmount) : <Delta pct={i.trade.pnlPct} />}
                      {i.trade.side === 'sell' && <span className="muted small"> ({fmtSol(i.trade.solAmount)})</span>}
                    </div>
                    <div className="small muted">
                      {i.trade.reason} · {nameOf(i.trade.strategyId)} · {i.trade.source === 'jupiter-quote' ? 'Fill: Jupiter-Quote' : 'Fill: Pool-Modell'}
                    </div>
                  </div>
                  <span className="note">{i.trade.mode === 'PAPER' ? '📄 Paper' : '🔥 Live'}</span>
                  <button className="link small" onClick={() => void window.memeradar.openExternal(`https://solscan.io/token/${i.trade.mint}`)}>Solscan ↗</button>
                </div>
              ) : (
                <div key={i.key} className={`feed-item sys ${i.event.level}`}>
                  <span className="feed-time">{fmtClock(i.ts)}</span>
                  <span className="feed-ico">{EVENT_ICON[i.event.type] ?? 'ℹ️'}</span>
                  <div className="feed-main">
                    <div className="feed-title">{i.event.message}</div>
                    {i.event.strategyId && <div className="small muted">{nameOf(i.event.strategyId)}</div>}
                  </div>
                </div>
              ),
            )}
          </div>
        )}
      </section>
    </div>
  );
}
