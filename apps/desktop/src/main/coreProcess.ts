/**
 * Runs the headless core in an Electron utilityProcess and keeps it alive.
 * Secrets are handed over via the private message channel (never argv/env).
 */
import { createRequire } from 'node:module';
import { utilityProcess, type UtilityProcess } from 'electron';

export interface CoreConnection {
  baseUrl: string;
  wsUrl: string;
  token: string;
}

export class CoreProcess {
  private child: UtilityProcess | null = null;
  private port: number | null = null;
  private restarts: number[] = [];
  private stopping = false;
  private readyWaiters: ((c: CoreConnection) => void)[] = [];

  constructor(
    private readonly opts: {
      dataDir: string;
      token: string;
      allowedOrigins: string[];
      getSecrets: () => Record<string, string>;
      onStatus: (status: 'starting' | 'ready' | 'crashed' | 'failed') => void;
      onNotify: (n: { title: string; body: string; kind: string; mint: string | null }) => void;
      vaultLoad: () => Promise<string | null>;
      vaultSave: (blob: string) => Promise<void>;
    },
  ) {}

  get connection(): CoreConnection | null {
    if (this.port === null) return null;
    return {
      baseUrl: `http://127.0.0.1:${this.port}`,
      wsUrl: `ws://127.0.0.1:${this.port}`,
      token: this.opts.token,
    };
  }

  waitReady(): Promise<CoreConnection> {
    const c = this.connection;
    if (c) return Promise.resolve(c);
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  start(): void {
    this.stopping = false;
    const entry = createRequire(import.meta.url).resolve('@memeradar/core/entry');
    this.opts.onStatus('starting');
    const child = utilityProcess.fork(entry, [], {
      serviceName: 'MemeRadar Core',
      stdio: 'pipe',
      execArgv: ['--disable-warning=ExperimentalWarning'],
    });
    this.child = child;
    child.stdout?.on('data', (d: Buffer) => process.stdout.write(d));
    child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
    child.on('message', (msg: { type?: string; port?: number; message?: string; title?: unknown; body?: unknown; kind?: unknown; mint?: unknown }) => {
      const vm = msg as { type?: string; id?: unknown; blob?: unknown };
      if ((vm?.type === 'vault:load' || vm?.type === 'vault:save') && typeof vm.id === 'number') {
        const id = vm.id;
        const op =
          vm.type === 'vault:load'
            ? this.opts.vaultLoad().then((blob) => ({ type: 'vault:loaded', id, blob }))
            : typeof vm.blob === 'string' && vm.blob.length < 10_000
              ? this.opts.vaultSave(vm.blob).then(() => ({ type: 'vault:saved', id, ok: true }))
              : Promise.reject(new Error('ungültiger Tresor-Inhalt'));
        void op
          .then((reply) => this.child?.postMessage(reply))
          .catch((err: unknown) =>
            this.child?.postMessage({ type: vm.type === 'vault:load' ? 'vault:loaded' : 'vault:saved', id, error: err instanceof Error ? err.message : 'Fehler' }),
          );
        return;
      }
      if (msg?.type === 'notify' && typeof msg.title === 'string' && typeof msg.body === 'string') {
        this.opts.onNotify({
          title: msg.title.slice(0, 120),
          body: msg.body.slice(0, 400),
          kind: typeof msg.kind === 'string' ? msg.kind : 'info',
          mint: typeof msg.mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(msg.mint) ? msg.mint : null,
        });
        return;
      }
      if (msg?.type === 'ready' && typeof msg.port === 'number') {
        this.port = msg.port;
        this.opts.onStatus('ready');
        const c = this.connection!;
        for (const w of this.readyWaiters.splice(0)) w(c);
      } else if (msg?.type === 'fatal') {
        process.stderr.write(`core fatal: ${msg.message ?? ''}\n`);
      }
    });
    child.on('exit', (code) => {
      this.port = null;
      this.child = null;
      if (this.stopping) return;
      this.opts.onStatus('crashed');
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 5 * 60_000);
      if (this.restarts.length >= 5) {
        this.opts.onStatus('failed');
        process.stderr.write(`core exited (${code}); too many restarts, giving up\n`);
        return;
      }
      this.restarts.push(now);
      setTimeout(() => this.start(), 1000 * this.restarts.length);
    });
    child.postMessage({
      type: 'init',
      apiToken: this.opts.token,
      dataDir: this.opts.dataDir,
      allowedOrigins: this.opts.allowedOrigins,
      secrets: this.opts.getSecrets(),
    });
  }

  pushSecrets(): void {
    this.child?.postMessage({ type: 'secrets', secrets: this.opts.getSecrets() });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill();
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      child.postMessage({ type: 'shutdown' });
    });
  }
}
