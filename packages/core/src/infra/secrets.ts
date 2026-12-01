/**
 * In-memory holder for secrets handed to the core by its host process
 * (Electron main decrypts them with safeStorage and sends them over IPC).
 * The core never persists, logs or returns secret values; only "is set" flags.
 */
import { SecretNameSchema, type SecretName, type SecretsStatus } from '@memeradar/shared';

export type SecretValues = Partial<Record<SecretName, string>>;

export class SecretsHolder {
  private values: SecretValues = {};
  private listeners = new Set<(changed: SecretName[]) => void>();

  /** Replaces all secrets. Unknown names are ignored, empty strings unset a secret. */
  replaceAll(next: Record<string, unknown>): void {
    const clean: SecretValues = {};
    for (const name of SecretNameSchema.options) {
      const v = next[name];
      if (typeof v === 'string' && v.trim().length > 0) clean[name] = v.trim();
    }
    const changed = SecretNameSchema.options.filter((n) => clean[n] !== this.values[n]);
    this.values = clean;
    if (changed.length > 0) for (const l of this.listeners) l(changed);
  }

  get(name: SecretName): string | undefined {
    return this.values[name];
  }

  status(): SecretsStatus {
    return Object.fromEntries(SecretNameSchema.options.map((n) => [n, this.values[n] !== undefined])) as SecretsStatus;
  }

  onChange(listener: (changed: SecretName[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Prevents accidental serialization of secret values (e.g. in logs). */
  toJSON(): SecretsStatus {
    return this.status();
  }
}
