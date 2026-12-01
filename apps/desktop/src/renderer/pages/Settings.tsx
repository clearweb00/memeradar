import { useEffect, useState } from 'react';
import { detectSecretInput, validateMainWalletInput, type SecretName, type Settings } from '@memeradar/shared';
import { api, ApiRequestError, type LiveState } from '../api';

const SECRET_FIELDS: { name: SecretName; label: string; placeholder: string; hint: string }[] = [
  { name: 'rpcPrimaryUrl', label: 'RPC-URL (primär)', placeholder: 'https://mainnet.helius-rpc.com/?api-key=…', hint: 'z. B. Helius. Enthält meist den API-Key.' },
  { name: 'rpcSecondaryUrl', label: 'RPC-URL (Failover)', placeholder: 'https://…', hint: 'Zweiter Anbieter für Ausfälle.' },
  { name: 'jupiterApiKey', label: 'Jupiter API-Key', placeholder: 'jup_…', hint: 'Von developers.jup.ag/portal (Free: 60 Anfragen/Min).' },
  { name: 'pumpPortalApiKey', label: 'PumpPortal API-Key', placeholder: '…', hint: 'Für Trade-Streams (ab M2).' },
];

export function SettingsPage({ live, onSettings }: { live: LiveState; onSettings: (s: Settings) => void }) {
  return (
    <div className="stack">
      <MainWalletSection current={live.settings?.mainWalletAddress ?? null} onSettings={onSettings} />
      <SecretsSection usingPublicRpc={live.settings?.usingPublicRpc ?? true} />
    </div>
  );
}

function MainWalletSection({ current, onSettings }: { current: string | null; onSettings: (s: Settings) => void }) {
  const [input, setInput] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  const onChange = (value: string) => {
    // Never keep a pasted secret in the field, not even for a moment.
    if (detectSecretInput(value) !== null) {
      setInput('');
      setMsg({
        kind: 'bad',
        text: 'Das war eine Seed Phrase oder ein Private Key! Eingabe sofort gelöscht und nicht gespeichert. Bitte NUR die öffentliche Adresse eingeben.',
      });
      return;
    }
    setInput(value);
    setMsg(null);
  };

  const save = async () => {
    const v = validateMainWalletInput(input);
    if (!v.ok) {
      setMsg({ kind: 'bad', text: v.code === 'INVALID_ADDRESS' ? 'Keine gültige Solana-Adresse.' : 'Eingabe abgelehnt.' });
      return;
    }
    try {
      onSettings(await api.setMainWallet(v.address));
      setInput('');
      setMsg({ kind: 'ok', text: 'Hauptwallet gespeichert. Bestände werden geladen.' });
    } catch (e) {
      setMsg({ kind: 'bad', text: e instanceof ApiRequestError ? e.message : 'Speichern fehlgeschlagen.' });
    }
  };

  return (
    <section className="card card-glow">
      <h2>🔑 Hauptwallet (nur lesen)</h2>
      <div className="alert alert-warn">
        Nur die <strong>öffentliche Adresse</strong> eintragen. Niemals Seed Phrase oder Private Key der Hauptwallet –
        MemeRadar braucht sie nicht und würde sie ablehnen.
      </div>
      <div className="muted small">Aktuell: <span className="mono">{current ?? 'nicht hinterlegt'}</span></div>
      <div className="row gap form-row">
        <input
          className="input mono"
          value={input}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Öffentliche Solana-Adresse, z. B. 9WzD…AWWM"
          spellCheck={false}
          autoComplete="off"
        />
        <button className="btn btn-primary" onClick={() => void save()} disabled={!input}>Speichern</button>
      </div>
      {msg && <div className={`alert ${msg.kind === 'ok' ? 'alert-ok' : 'alert-bad'}`}>{msg.text}</div>}
    </section>
  );
}

function SecretsSection({ usingPublicRpc }: { usingPublicRpc: boolean }) {
  const [status, setStatus] = useState<Record<string, boolean>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Record<string, { kind: 'ok' | 'bad'; text: string }>>({});

  useEffect(() => {
    void window.memeradar.secrets.status().then(setStatus);
  }, []);

  const save = async (name: SecretName, value: string) => {
    const res = await window.memeradar.secrets.set(name, value);
    setMsg((m) => ({ ...m, [name]: res.ok ? { kind: 'ok', text: value ? 'Verschlüsselt gespeichert.' : 'Entfernt.' } : { kind: 'bad', text: res.message ?? 'Fehler' } }));
    if (res.ok) {
      setValues((v) => ({ ...v, [name]: '' }));
      setStatus(await window.memeradar.secrets.status());
    }
  };

  return (
    <section className="card card-glow">
      <h2>🔐 API-Keys &amp; RPC</h2>
      <p className="muted small">
        Werte werden mit Windows-DPAPI verschlüsselt gespeichert und nie wieder angezeigt, geloggt oder an Dritte gesendet
        (außer an den jeweiligen Dienst selbst).
      </p>
      {usingPublicRpc && (
        <div className="alert alert-warn">Kein eigener RPC hinterlegt – es wird der öffentliche, stark limitierte Solana-RPC genutzt.</div>
      )}
      <div className="secrets">
        {SECRET_FIELDS.map((f) => (
          <div key={f.name} className="secret-row">
            <div>
              <div className="label">
                {f.label}{' '}
                <span className={status[f.name] ? 'tag-ok' : 'muted small'}>{status[f.name] ? '● hinterlegt' : '○ nicht gesetzt'}</span>
              </div>
              <div className="muted small">{f.hint}</div>
            </div>
            <div className="row gap">
              <input
                className="input mono"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={status[f.name] ? '•••••••• (neu eingeben zum Ersetzen)' : f.placeholder}
                value={values[f.name] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              />
              <button className="btn btn-primary" disabled={!values[f.name]} onClick={() => void save(f.name, values[f.name] ?? '')}>Speichern</button>
              {status[f.name] && <button className="btn" onClick={() => void save(f.name, '')}>Entfernen</button>}
            </div>
            {msg[f.name] && <div className={`alert ${msg[f.name]!.kind === 'ok' ? 'alert-ok' : 'alert-bad'}`}>{msg[f.name]!.text}</div>}
          </div>
        ))}
      </div>
    </section>
  );
}
