import { useState } from 'react';
import { useLiveState } from './api';
import { Ticker } from './components/Widgets';
import { Dashboard } from './pages/Dashboard';
import { Placeholder } from './pages/Placeholder';
import { SettingsPage } from './pages/Settings';

export type Page = 'dashboard' | 'positions' | 'feed' | 'history' | 'settings';

const NAV: { id: Page; icon: string; label: string; milestone?: string }[] = [
  { id: 'dashboard', icon: '📊', label: 'Dashboard' },
  { id: 'positions', icon: '🎯', label: 'Positionen', milestone: 'M2' },
  { id: 'feed', icon: '⚡', label: 'Live-Feed', milestone: 'M3' },
  { id: 'history', icon: '📜', label: 'Verlauf', milestone: 'M5' },
  { id: 'settings', icon: '⚙️', label: 'Einstellungen' },
];

const STATE_LABEL = { stopped: '😴 Bot schläft', running: '🟢 Bot jagt', paused: '⏸ Bot pausiert' } as const;

export function App() {
  const [page, setPage] = useState<Page>('dashboard');
  const [live, patch] = useLiveState();
  const mode = live.health?.mode ?? 'PAPER';

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="radar" aria-hidden />
          <div>
            <div className="brand-name">MemeRadar</div>
            <div className="brand-tag">Solana-Memecoin-Radar</div>
          </div>
        </div>
        <nav>
          {NAV.map((n) => (
            <button key={n.id} className={`nav-item${page === n.id ? ' active' : ''}`} onClick={() => setPage(n.id)}>
              <span className="ico" aria-hidden>{n.icon}</span>
              <span className="grow">{n.label}</span>
              {n.milestone && <span className="nav-tag">{n.milestone}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span className={`dot ${live.connected ? 'ok' : 'bad'}`} />
          {live.connected ? 'Core verbunden' : 'Core nicht verbunden'}
          {live.health && <span className="faint"> · v{live.health.version}</span>}
          <div className="nfa">NFA · DYOR · Nur Geld einsetzen, dessen Totalverlust du verkraftest.</div>
        </div>
      </aside>

      <main className="content">
        <header className="topbar">
          <h1>{NAV.find((n) => n.id === page)?.icon} {NAV.find((n) => n.id === page)?.label}</h1>
          <div className="topbar-right">
            <span className="chip">{STATE_LABEL[live.health?.state ?? 'stopped']}</span>
            <span className={`badge ${mode === 'LIVE' ? 'badge-live' : 'badge-paper'}`} title={mode === 'PAPER' ? 'Simulierter Handel – kein echtes Geld' : 'Echter Handel'}>
              {mode === 'LIVE' ? '🔥 LIVE' : '📄 PAPER'}
            </span>
          </div>
        </header>

        {page === 'dashboard' && <Ticker overview={live.mainWallet} />}
        {page === 'dashboard' && <Dashboard live={live} goToSettings={() => setPage('settings')} />}
        {page === 'settings' && <SettingsPage live={live} onSettings={(s) => patch({ settings: s })} />}
        {page === 'positions' && (
          <Placeholder icon="🎯" title="Offene Positionen" milestone="M2" text="Positionen mit Einstieg, PnL, Stop- und TP-Leveln sowie „Jetzt verkaufen“ folgen mit dem Paper-Trading." />
        )}
        {page === 'feed' && <Placeholder icon="⚡" title="Live-Feed" milestone="M3" text="„Bought $TOKEN – 0,2 SOL“ / „Sold $TOKEN – +35 %“ mit Grund, Zeit und Solscan-Link." />}
        {page === 'history' && <Placeholder icon="📜" title="Verlauf" milestone="M5" text="Abgeschlossene Trades mit Filtern und CSV-Export inklusive EUR-Werten (Steuer)." />}
      </main>
    </div>
  );
}
