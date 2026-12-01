import { useCallback, useEffect, useState } from 'react';
import { TokenDetailModal } from './components/TokenDetail';
import { FeedPage } from './pages/Feed';
import { BotWalletPage } from './pages/BotWallet';
import { useLiveState } from './api';
import { Ticker } from './components/Widgets';
import { api } from './api';
import { Dashboard } from './pages/Dashboard';
import { Placeholder } from './pages/Placeholder';
import { PositionsPage } from './pages/Positions';
import { ScannerPage } from './pages/Scanner';
import { SettingsPage } from './pages/Settings';

export type Page = 'dashboard' | 'scanner' | 'positions' | 'feed' | 'wallet' | 'history' | 'settings';

const NAV: { id: Page; icon: string; label: string; milestone?: string }[] = [
  { id: 'dashboard', icon: '📊', label: 'Dashboard' },
  { id: 'scanner', icon: '🔭', label: 'Scanner' },
  { id: 'positions', icon: '🎯', label: 'Positionen' },
  { id: 'feed', icon: '⚡', label: 'Live-Feed' },
  { id: 'wallet', icon: '🤖', label: 'Bot-Wallet' },
  { id: 'history', icon: '📜', label: 'Verlauf', milestone: 'M5' },
  { id: 'settings', icon: '⚙️', label: 'Einstellungen' },
];

const STATE_LABEL = { stopped: '😴 Bot schläft', running: '🟢 Bot jagt', paused: '⏸ Bot pausiert' } as const;


export function App() {
  const [page, setPage] = useState<Page>('dashboard');
  const [live, patch] = useLiveState();
  const [tokenMint, setTokenMint] = useState<string | null>(null);
  const openToken = useCallback((mint: string) => setTokenMint(mint), []);
  const closeToken = useCallback(() => setTokenMint(null), []);
  useEffect(() => window.memeradar.onOpenToken((mint) => setTokenMint(mint)), []);
  const mode = live.health?.mode ?? 'PAPER';
  const openCount = live.positions.filter((p) => p.status === 'open').length;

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
              {n.id === 'positions' && openCount > 0 && <span className="nav-tag hot">{openCount}</span>}
              {n.id === 'scanner' && (live.bot?.observing ?? 0) > 0 && <span className="nav-tag">{live.bot?.observing}</span>}
              {n.id === 'feed' && live.trades.length > 0 && <span className="nav-tag">{live.trades.length}</span>}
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
            <span className="chip">{STATE_LABEL[live.bot?.state ?? live.health?.state ?? 'stopped']}</span>
            <span className={`badge ${mode === 'LIVE' ? 'badge-live' : 'badge-paper'}`} title={mode === 'PAPER' ? 'Simulierter Handel – kein echtes Geld' : 'Echter Handel'}>
              {mode === 'LIVE' ? '🔥 LIVE' : '📄 PAPER'}
            </span>
          </div>
        </header>

        {page === 'dashboard' && <Ticker overview={live.mainWallet} />}
        {page === 'dashboard' && <Dashboard live={live} goToSettings={() => setPage('settings')} openToken={openToken} />}
        {page === 'settings' && <SettingsPage live={live} onSettings={(s) => patch({ settings: s })} />}
        {page === 'scanner' && <ScannerPage live={live} onStart={() => void api.botCommand('start')} openToken={openToken} />}
        {page === 'positions' && <PositionsPage live={live} openToken={openToken} />}
        {page === 'feed' && <FeedPage live={live} openToken={openToken} />}
        {page === 'wallet' && <BotWalletPage />}
        {page === 'history' && <Placeholder icon="📜" title="Verlauf" milestone="M5" text="Abgeschlossene Trades mit Filtern und CSV-Export inklusive EUR-Werten (Steuer)." />}
      </main>
      {tokenMint && <TokenDetailModal mint={tokenMint} onClose={closeToken} />}
    </div>
  );
}
