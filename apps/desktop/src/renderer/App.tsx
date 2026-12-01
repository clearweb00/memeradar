import { useState } from 'react';
import { useLiveState } from './api';
import { Dashboard } from './pages/Dashboard';
import { Placeholder } from './pages/Placeholder';
import { SettingsPage } from './pages/Settings';

export type Page = 'dashboard' | 'positions' | 'feed' | 'history' | 'settings';

const NAV: { id: Page; label: string; milestone?: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'positions', label: 'Positionen', milestone: 'M2' },
  { id: 'feed', label: 'Live-Feed', milestone: 'M3' },
  { id: 'history', label: 'Verlauf', milestone: 'M5' },
  { id: 'settings', label: 'Einstellungen' },
];

const STATE_LABEL = { stopped: 'Gestoppt', running: 'Läuft', paused: 'Pausiert' } as const;

export function App() {
  const [page, setPage] = useState<Page>('dashboard');
  const [live, patch] = useLiveState();
  const mode = live.health?.mode ?? 'PAPER';

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          MemeRadar
        </div>
        <nav>
          {NAV.map((n) => (
            <button
              key={n.id}
              className={`nav-item${page === n.id ? ' active' : ''}`}
              onClick={() => setPage(n.id)}
            >
              <span>{n.label}</span>
              {n.milestone && <span className="nav-tag">{n.milestone}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span className={`dot ${live.connected ? 'ok' : 'bad'}`} />
          {live.connected ? 'Core verbunden' : 'Core nicht verbunden'}
          {live.health && <div className="muted small">Core v{live.health.version}</div>}
        </div>
      </aside>

      <main className="content">
        <header className="topbar">
          <h1>{NAV.find((n) => n.id === page)?.label}</h1>
          <div className="topbar-right">
            <span className={`badge ${mode === 'LIVE' ? 'badge-live' : 'badge-paper'}`}>{mode}</span>
            <span className="muted">Bot: {STATE_LABEL[live.health?.state ?? 'stopped']}</span>
          </div>
        </header>

        {page === 'dashboard' && <Dashboard live={live} goToSettings={() => setPage('settings')} />}
        {page === 'settings' && <SettingsPage live={live} onSettings={(s) => patch({ settings: s })} />}
        {page === 'positions' && (
          <Placeholder title="Offene Positionen" milestone="M2" text="Positionen mit Einstieg, PnL, Stop- und TP-Leveln sowie „Jetzt verkaufen“ folgen mit dem Paper-Trading." />
        )}
        {page === 'feed' && (
          <Placeholder title="Live-Feed" milestone="M3" text="Käufe und Verkäufe mit Grund, Zeit und Solscan-Link erscheinen hier." />
        )}
        {page === 'history' && (
          <Placeholder title="Verlauf" milestone="M5" text="Abgeschlossene Trades mit Filtern und CSV-Export inklusive EUR-Werten." />
        )}
      </main>
    </div>
  );
}
