/**
 * End-to-end smoke test of the real Electron app (optional, needs `playwright`):
 *   npm run build && node scripts/e2e-smoke.cjs
 * Linux/CI: run under `xvfb-run -a` as a NON-root user (the app enforces the
 * Chromium sandbox, which refuses to run as root).
 *
 * Checks: app loads via app:// with CSP, core connects, a pasted seed phrase is
 * wiped from the input, a public address loads balances, an API key is stored
 * encrypted (no plaintext in secrets.json) and never appears in logs.
 * Uses a well-known public example address (read-only, no keys involved).
 */
const { _electron } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.E2E_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), 'memeradar-e2e-'));
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ADDR = process.env.E2E_ADDRESS ?? '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const TEST_KEY = 'jup_e2e_dummy_key_1234567890';

function check(cond, msg) {
  if (!cond) throw new Error(`CHECK FAILED: ${msg}`);
  console.log(`ok - ${msg}`);
}

(async () => {
  const userData = path.join(OUT, 'userdata');
  fs.rmSync(userData, { recursive: true, force: true });
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules/electron')),
    args: [...(process.env.E2E_EXTRA_ARGS ?? '').split(' ').filter(Boolean), `--user-data-dir=${userData}`, path.join(ROOT, 'apps/desktop')],
  });
  const logs = [];
  app.process().stdout.on('data', (d) => logs.push(String(d)));
  app.process().stderr.on('data', (d) => logs.push(String(d)));
  const win = await app.firstWindow();

  await win.waitForSelector('text=Core verbunden', { timeout: 30000 });
  check(win.url().startsWith('app://memeradar/'), 'renderer served via app:// protocol');
  await win.screenshot({ path: path.join(OUT, '1-dashboard-leer.png') });

  await win.click('button.nav-item:has-text("Einstellungen")');
  const input = win.locator('input[placeholder^="Öffentliche"]');
  await input.fill(SEED);
  await win.waitForSelector('text=Eingabe sofort gelöscht');
  check((await input.inputValue()) === '', 'pasted seed phrase is wiped immediately');
  await win.screenshot({ path: path.join(OUT, '2-seed-abgelehnt.png') });

  await input.fill(ADDR);
  await win.locator('button:has-text("Speichern")').first().click();
  await win.waitForSelector('text=Hauptwallet gespeichert');

  await win.click('button.nav-item:has-text("Dashboard")');
  // Wait until the SOL tile shows a balance (other tables, e.g. the tournament, render earlier).
  await win.waitForFunction(() => /SOL/.test(document.querySelector('.tile .value')?.textContent ?? ''), null, { timeout: 90000 });
  const kpis = await win.locator('.tile .value').allInnerTexts();
  check(/SOL/.test(kpis[0] ?? ''), `main wallet balance shown (${kpis[0]})`);
  await win.screenshot({ path: path.join(OUT, '3-dashboard-wallet.png') });

  await win.click('button.nav-item:has-text("Einstellungen")');
  const keyInput = win.locator('input[placeholder="jup_…"]');
  await keyInput.fill(TEST_KEY);
  await keyInput.locator('xpath=following-sibling::button[1]').click();
  await win.waitForSelector('text=Verschlüsselt gespeichert', { timeout: 10000 });
  const secretsRaw = fs.readFileSync(path.join(userData, 'secrets.json'), 'utf8');
  check(!secretsRaw.includes(TEST_KEY), 'secrets.json contains no plaintext key');
  // Remove the dummy key again so the core does not use it.
  await win.locator('button:has-text("Entfernen")').first().click();

  await app.close();
  const allLogs = logs.join('');
  check(!allLogs.includes(TEST_KEY), 'API key never appears in logs');
  check(!/abandon/.test(allLogs), 'seed phrase never appears in logs');
  console.log(`Screenshots: ${OUT}`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
