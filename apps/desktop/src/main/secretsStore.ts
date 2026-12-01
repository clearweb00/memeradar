/**
 * Encrypted storage of API keys / RPC URLs in the Electron main process.
 *
 * Uses Electron safeStorage (Windows: DPAPI, bound to the Windows user) via the
 * async API (the sync API is deprecated and removed in Electron 46).
 * Note: DPAPI protects against other Windows users and stolen files, NOT
 * against malware running as the same user. The bot wallet key (M4) therefore
 * gets an additional password layer.
 */
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import { SecretNameSchema, type SecretName, type SecretsStatus } from '@memeradar/shared';

interface FileFormat {
  version: 1;
  entries: Partial<Record<SecretName, string>>; // base64 ciphertext
}

export class SecretValidationError extends Error {}

export function validateSecret(name: SecretName, value: string): string {
  const v = value.trim();
  if (v.length === 0) return v; // empty = delete
  if (v.length > 500 || /\s/.test(v)) throw new SecretValidationError('Ungültiger Wert.');
  if (name === 'rpcPrimaryUrl' || name === 'rpcSecondaryUrl') {
    let url: URL;
    try {
      url = new URL(v);
    } catch {
      throw new SecretValidationError('Keine gültige URL.');
    }
    if (url.protocol !== 'https:') throw new SecretValidationError('RPC-URL muss mit https:// beginnen.');
  } else if (name === 'telegramBotToken') {
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(v)) throw new SecretValidationError('Ungültiges Telegram-Bot-Token (Format 123456:ABC…).');
  } else if (v.length < 8) {
    throw new SecretValidationError('API-Key zu kurz.');
  }
  return v;
}

export class SecretsStore {
  private readonly path: string;
  private values: Partial<Record<SecretName, string>> = {};

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'secrets.json');
  }

  async available(): Promise<boolean> {
    return safeStorage.isAsyncEncryptionAvailable();
  }

  async load(): Promise<void> {
    if (!existsSync(this.path)) return;
    const file = JSON.parse(await readFile(this.path, 'utf8')) as FileFormat;
    let reEncrypt = false;
    for (const name of SecretNameSchema.options) {
      const b64 = file.entries?.[name];
      if (!b64) continue;
      try {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(b64, 'base64'));
        this.values[name] = result;
        reEncrypt ||= shouldReEncrypt;
      } catch {
        // Undecryptable (e.g. other Windows user / reinstalled OS): drop it, user re-enters.
      }
    }
    if (reEncrypt) await this.persist();
  }

  all(): Partial<Record<SecretName, string>> {
    return { ...this.values };
  }

  status(): SecretsStatus {
    return Object.fromEntries(SecretNameSchema.options.map((n) => [n, Boolean(this.values[n])])) as SecretsStatus;
  }

  async set(name: SecretName, raw: string): Promise<void> {
    if (!(await this.available())) throw new SecretValidationError('Verschlüsselung (DPAPI) nicht verfügbar.');
    const value = validateSecret(name, raw);
    if (value) this.values[name] = value;
    else delete this.values[name];
    await this.persist();
  }

  private async persist(): Promise<void> {
    const entries: FileFormat['entries'] = {};
    for (const [name, value] of Object.entries(this.values) as [SecretName, string][]) {
      entries[name] = (await safeStorage.encryptStringAsync(value)).toString('base64');
    }
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, entries } satisfies FileFormat), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}
