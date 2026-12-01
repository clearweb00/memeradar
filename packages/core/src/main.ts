/**
 * Core entry point.
 *
 * Two hosting modes:
 * 1. Electron utilityProcess (`process.parentPort` exists): waits for an `init`
 *    message with { apiToken, dataDir, secrets, allowedOrigins }, answers with
 *    { type: 'ready', port }. Secrets updates arrive as { type: 'secrets' }.
 * 2. Headless (VPS / development): configuration via environment variables.
 *    MEMERADAR_DATA_DIR (required), MEMERADAR_API_PORT, MEMERADAR_API_TOKEN
 *    (generated and printed once if absent), MEMERADAR_RPC_URL,
 *    MEMERADAR_RPC_URL_2, MEMERADAR_JUPITER_API_KEY.
 *    Note: env vars are visible to other processes of the same user; on a VPS
 *    use a dedicated user account. The encrypted vault arrives in M4.
 */
import { z } from 'zod';
import { generateApiToken } from './api/server.js';
import { createCore, type Core } from './core.js';
import { VaultBlobSchema, type VaultBlob, type VaultStorage } from './wallet/vault.js';

/** Vault storage through the Electron main process (adds the DPAPI layer). */
class HostVaultStorage implements VaultStorage {
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  constructor(private readonly port: ParentPort) {}
  private call(msg: Record<string, unknown>): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.port.postMessage({ ...msg, id });
      setTimeout(() => {
        if (this.waiting.delete(id)) reject(new Error('Tresor-Speicher antwortet nicht'));
      }, 15_000);
    });
  }
  handle(msg: unknown): boolean {
    const m = msg as { type?: string; id?: number; blob?: string | null; ok?: boolean; error?: string };
    if ((m?.type !== 'vault:loaded' && m?.type !== 'vault:saved') || typeof m.id !== 'number') return false;
    const w = this.waiting.get(m.id);
    if (!w) return true;
    this.waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error));
    else w.resolve(m.type === 'vault:loaded' ? (m.blob ?? null) : true);
    return true;
  }
  async load(): Promise<VaultBlob | null> {
    const raw = (await this.call({ type: 'vault:load' })) as string | null;
    return raw ? VaultBlobSchema.parse(JSON.parse(raw)) : null;
  }
  async save(blob: VaultBlob): Promise<void> {
    await this.call({ type: 'vault:save', blob: JSON.stringify(blob) });
  }
}

const InitMessageSchema = z.object({
  type: z.literal('init'),
  apiToken: z.string().min(32),
  dataDir: z.string().min(1),
  allowedOrigins: z.array(z.string()).default([]),
  secrets: z.record(z.string(), z.string()).default({}),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).optional(),
});
const SecretsMessageSchema = z.object({ type: z.literal('secrets'), secrets: z.record(z.string(), z.string()) });
const ShutdownMessageSchema = z.object({ type: z.literal('shutdown') });

interface ParentPort {
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

async function runUnderElectron(parentPort: ParentPort): Promise<void> {
  let core: Core | null = null;
  const hostVault = new HostVaultStorage(parentPort);
  parentPort.on('message', (e) => {
    const msg = e.data;
    if (hostVault.handle(msg)) return;
    void (async () => {
      const init = InitMessageSchema.safeParse(msg);
      if (init.success && !core) {
        core = createCore({
          config: {
            dataDir: init.data.dataDir,
            api: { allowedOrigins: init.data.allowedOrigins },
            ...(init.data.logLevel ? { log: { level: init.data.logLevel } } : {}),
          },
          apiToken: init.data.apiToken,
          secrets: init.data.secrets,
          vaultStorage: hostVault,
        });
        const { port } = await core.start();
        core.notifier.setHostToast((n) => parentPort.postMessage({ type: 'notify', title: n.title, body: n.body, kind: n.kind, mint: n.mint ?? null }));
        parentPort.postMessage({ type: 'ready', port });
        return;
      }
      const secrets = SecretsMessageSchema.safeParse(msg);
      if (secrets.success && core) {
        core.secrets.replaceAll(secrets.data.secrets);
        return;
      }
      if (ShutdownMessageSchema.safeParse(msg).success) {
        await core?.stop();
        process.exit(0);
      }
    })().catch((err: unknown) => {
      parentPort.postMessage({ type: 'fatal', message: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
  });
}

async function runHeadless(): Promise<void> {
  const dataDir = process.env.MEMERADAR_DATA_DIR;
  if (!dataDir) {
    console.error('MEMERADAR_DATA_DIR fehlt.');
    process.exit(2);
  }
  let apiToken = process.env.MEMERADAR_API_TOKEN;
  if (!apiToken) {
    apiToken = generateApiToken();
    // Printed once to the operator's terminal on purpose (not via the logger).
    process.stdout.write(`API-Token (nur für diese Sitzung): ${apiToken}\n`);
  }
  const core = createCore({
    config: {
      dataDir,
      api: {
        port: Number(process.env.MEMERADAR_API_PORT ?? 0),
        allowedOrigins: (process.env.MEMERADAR_ALLOWED_ORIGINS ?? '').split(',').filter(Boolean),
      },
    },
    apiToken,
    secrets: {
      rpcPrimaryUrl: process.env.MEMERADAR_RPC_URL ?? '',
      rpcSecondaryUrl: process.env.MEMERADAR_RPC_URL_2 ?? '',
      jupiterApiKey: process.env.MEMERADAR_JUPITER_API_KEY ?? '',
      pumpPortalApiKey: process.env.MEMERADAR_PUMPPORTAL_API_KEY ?? '',
    },
  });
  const { port } = await core.start();
  process.stdout.write(`MemeRadar Core läuft auf http://127.0.0.1:${port}\n`);
  const shutdown = () => void core.stop().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (parentPort) void runUnderElectron(parentPort);
else void runHeadless();
