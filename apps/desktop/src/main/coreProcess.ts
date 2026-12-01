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
    child.on('message', (msg: { type?: string; port?: number; message?: string }) => {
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
