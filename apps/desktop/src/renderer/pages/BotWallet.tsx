/**
 * Bot wallet: create/import, unlock/lock, deposit info, whitelist, withdrawal,
 * execution test, LIVE gate & switch, backup export. Secrets are shown at most
 * once and never kept in component state longer than needed.
 */
import { useCallback, useEffect, useState } from 'react';
import type { BotWalletStatus } from '@memeradar/shared';
import { api, ApiRequestError } from '../api';
import { fmtSol, shortAddr } from '../format';

type Msg = { kind: 'ok' | 'bad'; text: string } | null;
const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : 'Fehler');
const solscan = (path: string) => void window.memeradar.openExternal(`https://solscan.io/${path}`);

export function BotWalletPage() {
  const [st, setSt] = useState<BotWalletStatus | null>(null);
  const [backup, setBackup] = useState<{ secret: string; title: string } | null>(null);
  const load = useCallback(() => void api.botWallet().then(setSt).catch(() => {}), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  if (!st) return <p className="muted">Lädt …</p>;
  return (
    <div className="stack">
      {!st.exists && <SetupCards onDone={(secret) => { if (secret) setBackup({ secret, title: 'Neue Bot-Wallet erstellt' }); load(); }} />}
      {st.exists && !st.unlocked && <UnlockCard address={st.address} onDone={setSt} />}
      {st.exists && st.unlocked && (
        <>
          <OverviewCard st={st} onChange={setSt} />
          <div className="grid grid-2">
            <WhitelistCard st={st} onChange={setSt} />
            <WithdrawCard st={st} onDone={load} />
          </div>
          <LiveCard st={st} onChange={load} />
          <div className="grid grid-2">
            <TestSwapCard st={st} onDone={load} />
            <BackupCard onSecret={(secret) => setBackup({ secret, title: 'Backup des Private Keys' })} />
          </div>
          <OrdersCard st={st} />
        </>
      )}
      {backup && <BackupModal title={backup.title} secret={backup.secret} onClose={() => setBackup(null)} />}
    </div>
  );
}

function PasswordInput(props: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <input
      className="input mono"
      type="password"
      autoComplete="off"
      placeholder={props.placeholder ?? 'Passwort'}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
    />
  );
}

function Alert({ msg }: { msg: Msg }) {
  return msg ? <div className={`alert ${msg.kind === 'ok' ? 'alert-ok' : 'alert-bad'}`}>{msg.text}</div> : null;
}

function SetupCards({ onDone }: { onDone: (secret: string | null) => void }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [secret, setSecret] = useState('');
  const [ipw, setIpw] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    if (pw !== pw2) return setMsg({ kind: 'bad', text: 'Passwörter stimmen nicht überein.' });
    setBusy(true);
    try {
      const r = await api.botWalletCreate(pw);
      setPw('');
      setPw2('');
      onDone(r.backupSecret);
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const doImport = async () => {
    setBusy(true);
    try {
      await api.botWalletImport(secret, ipw);
      setSecret('');
      setIpw('');
      onDone(null);
    } catch (e) {
      setSecret('');
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="card card-glow">
        <h2>🤖 Bot-Wallet einrichten</h2>
        <div className="alert alert-warn">
          Die Bot-Wallet ist eine <strong>separate Wallet nur für den Bot</strong> mit kleinem Budget. Niemals den Key deiner
          Hauptwallet verwenden – MemeRadar lehnt ihn ab. Der Key wird mit deinem Passwort (scrypt + AES-256) und zusätzlich mit
          Windows-DPAPI verschlüsselt und verlässt diesen PC nie.
        </div>
        <Alert msg={msg} />
      </section>
      <div className="grid grid-2">
        <section className="card">
          <h2>✨ Neue Bot-Wallet erstellen (empfohlen)</h2>
          <p className="muted small">Mindestens 10 Zeichen. Ohne Passwort ist der Key nicht wiederherstellbar – den Backup-Key bekommst du einmalig angezeigt.</p>
          <div className="stack" style={{ gap: 8 }}>
            <PasswordInput value={pw} onChange={setPw} placeholder="Passwort (min. 10 Zeichen)" />
            <PasswordInput value={pw2} onChange={setPw2} placeholder="Passwort wiederholen" />
            <button className="btn btn-primary" disabled={busy || pw.length < 10} onClick={() => void create()}>🔐 Bot-Wallet erstellen</button>
          </div>
        </section>
        <section className="card">
          <h2>📥 Separate Wallet importieren</h2>
          <p className="muted small">Private Key einer eigens angelegten Wallet (z. B. zweites Phantom-Konto) im Base58- oder JSON-Format.</p>
          <div className="stack" style={{ gap: 8 }}>
            <input className="input mono" type="password" autoComplete="off" placeholder="Private Key der SEPARATEN Bot-Wallet" value={secret} onChange={(e) => setSecret(e.target.value)} />
            <PasswordInput value={ipw} onChange={setIpw} placeholder="Neues Passwort für MemeRadar (min. 10 Zeichen)" />
            <button className="btn" disabled={busy || !secret || ipw.length < 10} onClick={() => void doImport()}>Importieren</button>
          </div>
        </section>
      </div>
    </>
  );
}

function UnlockCard({ address, onDone }: { address: string | null; onDone: (s: BotWalletStatus) => void }) {
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const unlock = async () => {
    try {
      onDone(await api.botWalletUnlock(pw));
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setPw('');
    }
  };
  return (
    <section className="card card-glow">
      <h2>🔒 Bot-Wallet gesperrt</h2>
      <p className="muted small">Nach jedem Neustart gesperrt. Im PAPER-Modus wird sie nicht gebraucht. Adresse: <span className="mono">{address}</span></p>
      <div className="row gap form-row">
        <PasswordInput value={pw} onChange={setPw} />
        <button className="btn btn-primary" disabled={!pw} onClick={() => void unlock()}>Entsperren</button>
      </div>
      <Alert msg={msg} />
    </section>
  );
}

function OverviewCard({ st, onChange }: { st: BotWalletStatus; onChange: (s: BotWalletStatus) => void }) {
  return (
    <section className="card card-glow">
      <div className="card-head">
        <div>
          <div className="hero-label">🤖 Bot-Wallet</div>
          <div className="hero-value" style={{ fontSize: 40 }}>{st.solBalance === null ? '–' : fmtSol(st.solBalance)}</div>
          <button className="link mono small" onClick={() => solscan(`account/${st.address}`)}>{st.address} ↗</button>
        </div>
        <div className="row gap">
          <button className="btn" onClick={() => void navigator.clipboard?.writeText(st.address ?? '')}>📋 Adresse kopieren</button>
          <button className="btn" onClick={() => void api.botWalletLock().then(onChange)}>🔒 Sperren</button>
        </div>
      </div>
      <p className="muted small">
        Einzahlen: Sende SOL von deiner Hauptwallet an diese Adresse. Empfohlen für den Start: höchstens 0,5–1 SOL. Mini-LIVE-Limits:{' '}
        {st.liveLimits.perTradeSol} SOL pro Trade, max. {st.liveLimits.maxExposureSol} SOL gleichzeitig im Markt.
      </p>
    </section>
  );
}

function WhitelistCard({ st, onChange }: { st: BotWalletStatus; onChange: (s: BotWalletStatus) => void }) {
  const [addr, setAddr] = useState('');
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const save = async () => {
    try {
      onChange(await api.whitelistSet(addr, pw));
      setAddr('');
      setMsg({ kind: 'ok', text: 'Gespeichert.' });
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setPw('');
    }
  };
  const w = st.whitelist;
  return (
    <section className="card">
      <h2>🏦 Auszahlungsadresse (Whitelist)</h2>
      <p className="muted small">Auszahlungen gehen ausschließlich hierhin – deine Hauptwallet. Änderungen werden erst nach 24 Stunden aktiv.</p>
      <div className="small">Aktiv: <span className="mono">{w.active ?? 'nicht festgelegt'}</span></div>
      {w.pending && (
        <div className="alert alert-warn">
          ⏳ Neue Adresse <span className="mono">{shortAddr(w.pending)}</span> wird aktiv am {new Date(w.activatesAt!).toLocaleString('de-DE')}.{' '}
          <button className="link" onClick={() => void api.whitelistCancel().then(onChange)}>Verwerfen</button>
        </div>
      )}
      <div className="stack" style={{ gap: 8, marginTop: 8 }}>
        <input className="input mono" placeholder="Öffentliche Adresse deiner Hauptwallet" value={addr} onChange={(e) => setAddr(e.target.value)} />
        <div className="row gap">
          <PasswordInput value={pw} onChange={setPw} />
          <button className="btn" disabled={!addr || !pw} onClick={() => void save()}>{w.active ? 'Ändern (24 h)' : 'Festlegen'}</button>
        </div>
      </div>
      <Alert msg={msg} />
    </section>
  );
}

function WithdrawCard({ st, onDone }: { st: BotWalletStatus; onDone: () => void }) {
  const [amount, setAmount] = useState('');
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const value: number | 'max' = amount.trim().toLowerCase() === 'max' ? 'max' : Number(amount.replace(',', '.'));
  const go = async () => {
    setBusy(true);
    try {
      const r = await api.withdraw(value, pw);
      setMsg({ kind: 'ok', text: `✅ ${r.amountSol.toFixed(4)} SOL an ${shortAddr(r.to)} überwiesen. Signatur ${shortAddr(r.signature)}` });
      onDone();
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
      setPw('');
      setConfirm(false);
    }
  };
  const target = st.whitelist.active;
  return (
    <section className="card">
      <h2>💸 Auszahlen an Hauptwallet</h2>
      {!target ? (
        <p className="muted">Zuerst eine Auszahlungsadresse festlegen.</p>
      ) : (
        <>
          <p className="muted small">Ziel: <span className="mono">{shortAddr(target)}</span> (fest, nicht änderbar beim Auszahlen)</p>
          <div className="row gap">
            <input className="input" placeholder="Betrag in SOL oder „max“" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <PasswordInput value={pw} onChange={setPw} />
          </div>
          {!confirm ? (
            <button className="btn" style={{ marginTop: 8 }} disabled={!pw || !(value === 'max' || value > 0)} onClick={() => setConfirm(true)}>Auszahlen …</button>
          ) : (
            <div className="alert alert-warn">
              {value === 'max' ? 'Gesamtes Guthaben' : `${value} SOL`} an {shortAddr(target)} senden?{' '}
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void go()}>{busy ? '…' : 'Ja, senden'}</button>{' '}
              <button className="btn btn-sm" onClick={() => setConfirm(false)}>Abbrechen</button>
            </div>
          )}
        </>
      )}
      <Alert msg={msg} />
    </section>
  );
}

function LiveCard({ st, onChange }: { st: BotWalletStatus; onChange: () => void }) {
  const [pw, setPw] = useState('');
  const [ack, setAck] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const anyPassed = st.gates.some((g) => g.passed);
  const toggle = async (mode: 'PAPER' | 'LIVE') => {
    try {
      await api.setMode(mode, pw || undefined, ack);
      setMsg({ kind: 'ok', text: mode === 'LIVE' ? '🔥 LIVE-Modus aktiv (Mini-Limits).' : '📄 PAPER-Modus aktiv.' });
      onChange();
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setPw('');
    }
  };
  return (
    <section className={`card ${st.mode === 'LIVE' ? 'card-live' : ''}`}>
      <div className="card-head">
        <h2>🚦 LIVE-Freigabe (Gate)</h2>
        <span className={`badge ${st.mode === 'LIVE' ? 'badge-live' : 'badge-paper'}`}>{st.mode === 'LIVE' ? '🔥 LIVE' : '📄 PAPER'}</span>
      </div>
      <table className="table compact">
        <thead>
          <tr>
            <th>Strategie</th>
            <th className="num">Paper-Trades</th>
            <th className="num">Expectancy</th>
            <th className="num">Max. Drawdown</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {st.gates.map((g) => (
            <tr key={g.strategyId}>
              <td><strong>{g.name}</strong></td>
              <td className="num">
                <span className="share"><i style={{ width: `${Math.min(100, (g.trades / g.required) * 100)}%` }} /></span>
                {g.trades}/{g.required}
              </td>
              <td className="num">{g.expectancySol === null ? '–' : `${g.expectancySol >= 0 ? '+' : ''}${g.expectancySol.toFixed(4)} SOL`}</td>
              <td className="num">{g.maxDrawdownSol.toFixed(3)} / {g.drawdownLimitSol.toFixed(2)}</td>
              <td className="small">{g.passed ? <span className="tag-ok">✓ bestanden</span> : <span className="muted">🔒 {g.reasons[0]}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {st.mode === 'LIVE' ? (
        <button className="btn" onClick={() => void toggle('PAPER')}>📄 Zurück zu PAPER</button>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          <label className="row gap small">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} disabled={!anyPassed} />
            Mir ist klar: Memecoins können wertlos werden. Ich setze nur Geld ein, dessen Totalverlust ich verkrafte. Keine Gewinngarantie.
          </label>
          <div className="row gap">
            <PasswordInput value={pw} onChange={setPw} />
            <button className="btn btn-danger" disabled={!anyPassed || !ack || !pw} onClick={() => void toggle('LIVE')}>🔥 LIVE aktivieren</button>
          </div>
          {!anyPassed && <p className="small faint">LIVE bleibt gesperrt, bis eine Strategie ≥ 100 Paper-Trades mit positiver Expectancy nach Kosten erreicht.</p>}
        </div>
      )}
      <Alert msg={msg} />
    </section>
  );
}

function TestSwapCard({ st, onDone }: { st: BotWalletStatus; onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.testSwap(pw);
      setMsg({ kind: 'ok', text: `✅ Test erfolgreich. Kosten ${r.costSol.toFixed(5)} SOL. Kauf ${shortAddr(r.buySignature)}, Verkauf ${shortAddr(r.sellSignature)}` });
      onDone();
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
      setPw('');
      setConfirm(false);
    }
  };
  return (
    <section className="card">
      <h2>🧪 Ausführungstest (echtes Geld)</h2>
      <p className="muted small">
        Tauscht {st.liveLimits.testSwapSol} SOL in USDC und sofort zurück – prüft Tresor, TxInspector, Jupiter und das Landen der Transaktion.
        Kostet ca. 0,0001–0,0005 SOL Gebühren. Erfordert Guthaben ≥ 0,03 SOL.
      </p>
      <div className="row gap">
        <PasswordInput value={pw} onChange={setPw} />
        {!confirm ? (
          <button className="btn" disabled={!pw || (st.solBalance ?? 0) < 0.03} onClick={() => setConfirm(true)}>Test starten …</button>
        ) : (
          <>
            <button className="btn btn-danger" disabled={busy} onClick={() => void run()}>{busy ? 'Läuft …' : 'Ja, echten Test-Swap ausführen'}</button>
            <button className="btn" onClick={() => setConfirm(false)}>Abbrechen</button>
          </>
        )}
      </div>
      <Alert msg={msg} />
    </section>
  );
}

function BackupCard({ onSecret }: { onSecret: (s: string) => void }) {
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const go = async () => {
    try {
      onSecret((await api.botWalletExport(pw)).backupSecret);
    } catch (e) {
      setMsg({ kind: 'bad', text: errText(e) });
    } finally {
      setPw('');
    }
  };
  return (
    <section className="card">
      <h2>🗝️ Backup des Private Keys</h2>
      <p className="muted small">Nur für die Wiederherstellung (z. B. nach Windows-Neuinstallation). Niemals weitergeben, nicht in Chats einfügen.</p>
      <div className="row gap">
        <PasswordInput value={pw} onChange={setPw} />
        <button className="btn" disabled={!pw} onClick={() => void go()}>Anzeigen</button>
      </div>
      <Alert msg={msg} />
    </section>
  );
}

function OrdersCard({ st }: { st: BotWalletStatus }) {
  if (st.orders.length === 0) return null;
  return (
    <section className="card">
      <h2>🧾 Letzte LIVE-Orders</h2>
      <table className="table compact">
        <tbody>
          {st.orders.map((o) => (
            <tr key={o.id}>
              <td className="small">{new Date(o.createdAt).toLocaleString('de-DE')}</td>
              <td>{o.side === 'buy' ? '🟢 Kauf' : '🔴 Verkauf'} · {o.purpose}</td>
              <td className="mono small">{shortAddr(o.mint)}</td>
              <td><span className={`status ${o.status === 'confirmed' ? 'st-buy' : o.status === 'failed' ? 'st-rej' : 'st-obs'}`}>{o.status}</span></td>
              <td className="reason">{o.error ?? ''}</td>
              <td>{o.signature && <button className="link small" onClick={() => solscan(`tx/${o.signature}`)}>Solscan ↗</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function BackupModal({ title, secret, onClose }: { title: string; secret: string; onClose: () => void }) {
  const [saved, setSaved] = useState(false);
  const [show, setShow] = useState(false);
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" style={{ maxWidth: 720 }} role="dialog" aria-modal="true" aria-label={title}>
        <h1 style={{ fontSize: 20 }}>🗝️ {title}</h1>
        <div className="alert alert-warn">
          Das ist der Private Key deiner <strong>Bot-Wallet</strong>. Speichere ihn offline (Passwortmanager oder Papier). Wer ihn hat, kann das
          Bot-Guthaben stehlen. Er wird hier nur jetzt angezeigt.
        </div>
        <div className="secret-box mono">{show ? secret : '•'.repeat(64)}</div>
        <div className="row gap">
          <button className="btn" onClick={() => setShow(!show)}>{show ? '🙈 Verbergen' : '👁️ Anzeigen'}</button>
          <button className="btn" onClick={() => void navigator.clipboard?.writeText(secret)}>📋 Kopieren</button>
        </div>
        <label className="row gap small" style={{ marginTop: 12 }}>
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> Ich habe den Key sicher gespeichert.
        </label>
        <button className="btn btn-primary" style={{ marginTop: 10 }} disabled={!saved} onClick={onClose}>Fertig</button>
      </div>
    </div>
  );
}
