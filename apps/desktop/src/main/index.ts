/**
 * Electron main process: window, tray, hardening, core process, encrypted secrets.
 * Business logic lives in the core; this process only hosts and secures it.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  protocol,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron';
import { SecretNameSchema } from '@memeradar/shared';
import { CoreProcess } from './coreProcess.js';
import { SecretsStore, SecretValidationError } from './secretsStore.js';

const APP_SCHEME = 'app';
const APP_ORIGIN = `${APP_SCHEME}://memeradar`;
const DEV_URL = process.env.ELECTRON_RENDERER_URL; // set by electron-vite in dev
const RENDERER_DIR = join(import.meta.dirname, '../renderer');
const PRELOAD = join(import.meta.dirname, '../preload/index.cjs');
const ICON = join(import.meta.dirname, '../../resources/icon.png');
/** External links the UI may open (in the system browser). */
const EXTERNAL_ALLOW = [/^https:\/\/solscan\.io\//, /^https:\/\/dexscreener\.com\//, /^https:\/\/rugcheck\.xyz\//];

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  'connect-src http://127.0.0.1:* ws://127.0.0.1:*',
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.enableSandbox();
app.setAppUserModelId('de.memeradar.app'); // required for Windows toasts (M3)

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let coreStatus = 'starting';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  void app.whenReady().then(bootstrap);
}

async function bootstrap(): Promise<void> {
  const secrets = new SecretsStore(app.getPath('userData'));
  await secrets.load().catch((err: unknown) => process.stderr.write(`secrets load failed: ${String(err)}\n`));

  const core = new CoreProcess({
    dataDir: app.getPath('userData'),
    token: randomBytes(32).toString('hex'),
    allowedOrigins: DEV_URL ? [new URL(DEV_URL).origin] : [APP_ORIGIN],
    getSecrets: () => secrets.all() as Record<string, string>,
    onStatus: (s) => {
      coreStatus = s;
      updateTray();
      mainWindow?.webContents.send('core:status', s);
    },
    vaultLoad: async () => {
      const file = join(app.getPath('userData'), 'vault.bin');
      if (!existsSync(file)) return null;
      const { result } = await safeStorage.decryptStringAsync(Buffer.from(await readFile(file, 'utf8'), 'base64'));
      return result;
    },
    vaultSave: async (blob) => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Windows-Verschlüsselung (DPAPI) nicht verfügbar');
      const file = join(app.getPath('userData'), 'vault.bin');
      const enc = (await safeStorage.encryptStringAsync(blob)).toString('base64');
      await writeFile(`${file}.tmp`, enc, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    },
    onNotify: (n) => {
      if (!Notification.isSupported()) return;
      const toast = new Notification({ title: n.title, body: n.body.replace(/https?:\/\/\S+/g, '').trim(), icon: ICON, silent: n.kind === 'buy' });
      toast.on('click', () => {
        showWindow();
        if (n.mint) mainWindow?.webContents.send('ui:open-token', n.mint);
      });
      toast.show();
    },
  });
  core.start();

  // Serve the built renderer from app://memeradar/ with a strict CSP (no file:// access).
  protocol.handle(APP_SCHEME, async (req) => {
    const { pathname } = new URL(req.url);
    const target = normalize(join(RENDERER_DIR, decodeURIComponent(pathname === '/' ? '/index.html' : pathname)));
    if (!target.startsWith(RENDERER_DIR + sep)) return new Response('Forbidden', { status: 403 });
    const res = await net.fetch(pathToFileURL(target).toString());
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', CSP);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, headers });
  });

  // Deny every permission request (camera, notifications via web API, etc.).
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const fromOurUi = (e: IpcMainInvokeEvent): boolean => {
    const url = e.senderFrame?.url ?? '';
    return url.startsWith(`${APP_ORIGIN}/`) || (DEV_URL !== undefined && url.startsWith(DEV_URL));
  };
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (e: IpcMainInvokeEvent, ...args: A): R => {
      if (!fromOurUi(e)) throw new Error('forbidden');
      return fn(...args);
    };

  ipcMain.handle('core:connection', guard(() => core.waitReady()));
  ipcMain.handle('secrets:status', guard(() => secrets.status()));
  ipcMain.handle(
    'secrets:set',
    guard(async (name: unknown, value: unknown) => {
      const n = SecretNameSchema.safeParse(name);
      if (!n.success || typeof value !== 'string') return { ok: false, message: 'Ungültige Eingabe.' };
      try {
        await secrets.set(n.data, value);
        core.pushSecrets();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: err instanceof SecretValidationError ? err.message : 'Speichern fehlgeschlagen.' };
      }
    }),
  );
  ipcMain.handle(
    'shell:openExternal',
    guard(async (url: unknown) => {
      if (typeof url === 'string' && EXTERNAL_ALLOW.some((re) => re.test(url))) await shell.openExternal(url);
    }),
  );

  createWindow();
  createTray();

  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', (e) => {
    if (core.connection !== null || coreStatus === 'starting') {
      e.preventDefault();
      void core.stop().finally(() => {
        coreStatus = 'stopped';
        app.exit(0);
      });
    }
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0d1117',
    title: 'MemeRadar',
    icon: ICON,
    show: false,
    webPreferences: {
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  const wc = mainWindow.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (EXTERNAL_ALLOW.some((re) => re.test(url))) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    const ok = url.startsWith(`${APP_ORIGIN}/`) || (DEV_URL !== undefined && url.startsWith(DEV_URL));
    if (!ok) e.preventDefault();
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  // Closing the window keeps the bot running in the tray.
  mainWindow.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });
  void mainWindow.loadURL(DEV_URL ?? `${APP_ORIGIN}/index.html`);
}

function showWindow(): void {
  if (!mainWindow) createWindow();
  mainWindow?.show();
  mainWindow?.focus();
}

const STATUS_LABEL: Record<string, string> = {
  starting: 'Core startet …',
  ready: 'Core läuft · PAPER · Bot gestoppt',
  crashed: 'Core neu gestartet',
  failed: 'Core-Fehler – bitte App neu starten',
  stopped: 'Core gestoppt',
};

function createTray(): void {
  const img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('MemeRadar');
  tray.on('click', showWindow);
  updateTray();
}

function updateTray(): void {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'MemeRadar öffnen', click: showWindow },
      { type: 'separator' },
      { label: STATUS_LABEL[coreStatus] ?? coreStatus, enabled: false },
      { type: 'separator' },
      {
        label: 'Beenden',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}
