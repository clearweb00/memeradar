/**
 * KeyVault for the BOT wallet (never the main wallet).
 *
 * Layers:
 *  1. Password: scrypt (N=2^16, r=8, p=1) -> AES-256-GCM over the 32-byte seed,
 *     with the public key as additional authenticated data (tamper-evident).
 *  2. Host: in the desktop app the layer-1 blob is additionally wrapped with
 *     Windows DPAPI (Electron safeStorage) by the main process.
 *
 * In memory the key exists only as a NON-EXTRACTABLE WebCrypto key inside a
 * Kit KeyPairSigner. Raw seed bytes are zeroed right after use. The vault is
 * always locked after a restart. Wrong passwords are rate-limited.
 */
import { randomBytes, scrypt as scryptCb, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { createKeyPairSignerFromPrivateKeyBytes, getBase58Decoder, getBase58Encoder, type KeyPairSigner } from '@solana/kit';
import { z } from 'zod';

const scrypt = promisify(scryptCb) as (pw: string | Buffer, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;

const KDF = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export const MIN_PASSWORD_LENGTH = 10;

export const VaultBlobSchema = z.object({
  v: z.literal(1),
  kdf: z.literal('scrypt'),
  N: z.number().int(),
  r: z.number().int(),
  p: z.number().int(),
  salt: z.string(),
  iv: z.string(),
  tag: z.string(),
  ct: z.string(),
  address: z.string(),
  createdAt: z.string(),
});
export type VaultBlob = z.infer<typeof VaultBlobSchema>;

export class VaultError extends Error {
  constructor(
    readonly code: 'BAD_REQUEST' | 'WRONG_PASSWORD' | 'LOCKED' | 'NO_WALLET' | 'EXISTS' | 'RATE_LIMITED' | 'SECRET_REJECTED',
    message: string,
  ) {
    super(message);
    this.name = 'VaultError';
  }
}

export function checkPasswordPolicy(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new VaultError('BAD_REQUEST', `Passwort muss mindestens ${MIN_PASSWORD_LENGTH} Zeichen haben.`);
  }
  if (password.length > 256) throw new VaultError('BAD_REQUEST', 'Passwort zu lang.');
}

async function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return scrypt(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: KDF.maxmem });
}

export async function encryptSeed(seed: Uint8Array, password: string, address: string): Promise<VaultBlob> {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(password, salt, KDF.N, KDF.r, KDF.p);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`memeradar-vault-v1:${address}`));
    const ct = Buffer.concat([cipher.update(seed), cipher.final()]);
    return {
      v: 1,
      kdf: 'scrypt',
      N: KDF.N,
      r: KDF.r,
      p: KDF.p,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
      address,
      createdAt: new Date().toISOString(),
    };
  } finally {
    key.fill(0);
  }
}

/** Returns the seed (caller must zero it) or throws WRONG_PASSWORD (also for tampered blobs). */
export async function decryptSeed(blob: VaultBlob, password: string): Promise<Uint8Array> {
  if (blob.N > 2 ** 20 || blob.r > 16 || blob.p > 4) throw new VaultError('BAD_REQUEST', 'Ungültige Vault-Parameter');
  const key = await deriveKey(password, Buffer.from(blob.salt, 'base64'), blob.N, blob.r, blob.p);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
    decipher.setAAD(Buffer.from(`memeradar-vault-v1:${blob.address}`));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(blob.ct, 'base64')), decipher.final()]));
  } catch {
    throw new VaultError('WRONG_PASSWORD', 'Falsches Passwort (oder beschädigter Tresor).');
  } finally {
    key.fill(0);
  }
}

/** Parses a secret key in base58 (64 bytes, Phantom/Solflare export) or JSON byte-array format. */
export function parseSecretKey(input: string): { seed: Uint8Array; publicKey: Uint8Array | null } {
  const s = input.trim();
  let bytes: Uint8Array;
  if (s.startsWith('[')) {
    const arr = z.array(z.number().int().min(0).max(255)).safeParse(JSON.parse(s));
    if (!arr.success) throw new VaultError('BAD_REQUEST', 'Ungültiges Schlüsselformat.');
    bytes = Uint8Array.from(arr.data);
  } else {
    try {
      bytes = new Uint8Array(getBase58Encoder().encode(s));
    } catch {
      throw new VaultError('BAD_REQUEST', 'Ungültiges Schlüsselformat (Base58 erwartet).');
    }
  }
  if (bytes.length === 64) return { seed: bytes.slice(0, 32), publicKey: bytes.slice(32) };
  if (bytes.length === 32) return { seed: bytes, publicKey: null };
  throw new VaultError('BAD_REQUEST', 'Private Key muss 32 oder 64 Byte lang sein.');
}

export interface VaultStorage {
  load(): Promise<VaultBlob | null>;
  save(blob: VaultBlob): Promise<void>;
}

/** Headless storage: layer-1 blob in a 0600 file (no DPAPI outside Windows/Electron). */
export class FileVaultStorage implements VaultStorage {
  constructor(private readonly path: string) {}
  async load(): Promise<VaultBlob | null> {
    if (!existsSync(this.path)) return null;
    return VaultBlobSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')));
  }
  async save(blob: VaultBlob): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(blob), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

export class MemoryVaultStorage implements VaultStorage {
  blob: VaultBlob | null = null;
  async load() {
    return this.blob;
  }
  async save(b: VaultBlob) {
    this.blob = b;
  }
}

const b58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);

export class KeyVault {
  private signer: KeyPairSigner | null = null;
  private blob: VaultBlob | null | undefined = undefined;
  private failures = 0;
  private lockedUntil = 0;

  constructor(
    private readonly storage: VaultStorage,
    private readonly now: () => number = Date.now,
  ) {}

  private async currentBlob(): Promise<VaultBlob | null> {
    if (this.blob === undefined) this.blob = await this.storage.load();
    return this.blob;
  }

  async status(): Promise<{ exists: boolean; unlocked: boolean; address: string | null }> {
    const blob = await this.currentBlob();
    return { exists: blob !== null, unlocked: this.signer !== null, address: blob?.address ?? null };
  }

  get unlockedSigner(): KeyPairSigner {
    if (!this.signer) throw new VaultError('LOCKED', 'Bot-Wallet ist gesperrt. Bitte mit Passwort entsperren.');
    return this.signer;
  }

  get isUnlocked(): boolean {
    return this.signer !== null;
  }

  /** Creates a fresh keypair. Returns the backup secret ONCE (base58, 64 bytes). */
  async create(password: string): Promise<{ address: string; backupSecret: string }> {
    checkPasswordPolicy(password);
    if (await this.currentBlob()) throw new VaultError('EXISTS', 'Es existiert bereits eine Bot-Wallet.');
    const seed = new Uint8Array(randomBytes(32));
    try {
      return await this.storeSeed(seed, password, null, true);
    } finally {
      seed.fill(0);
    }
  }

  /** Imports the secret key of a SEPARATE wallet. `forbiddenAddresses` = main wallet etc. */
  async import(secret: string, password: string, forbiddenAddresses: string[]): Promise<{ address: string }> {
    checkPasswordPolicy(password);
    if (await this.currentBlob()) throw new VaultError('EXISTS', 'Es existiert bereits eine Bot-Wallet.');
    const { seed, publicKey } = parseSecretKey(secret);
    try {
      const { address } = await this.storeSeed(seed, password, publicKey, false, forbiddenAddresses);
      return { address };
    } finally {
      seed.fill(0);
    }
  }

  private async storeSeed(
    seed: Uint8Array,
    password: string,
    expectedPub: Uint8Array | null,
    withBackup: boolean,
    forbidden: string[] = [],
  ): Promise<{ address: string; backupSecret: string }> {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(seed, false);
    const address = signer.address as string;
    if (expectedPub && b58(expectedPub) !== address) {
      throw new VaultError('BAD_REQUEST', 'Private Key passt nicht zum enthaltenen Public Key.');
    }
    if (forbidden.includes(address)) {
      throw new VaultError(
        'SECRET_REJECTED',
        'Das ist der Schlüssel deiner HAUPTWALLET. MemeRadar nimmt ihn nicht an – bitte eine separate Bot-Wallet verwenden.',
      );
    }
    const blob = await encryptSeed(seed, password, address);
    await this.storage.save(blob);
    this.blob = blob;
    this.signer = signer;
    let backupSecret = '';
    if (withBackup) {
      const full = new Uint8Array(64);
      full.set(seed, 0);
      full.set(getBase58Encoder().encode(address), 32);
      backupSecret = b58(full);
      full.fill(0);
    }
    return { address, backupSecret };
  }

  async unlock(password: string): Promise<{ address: string }> {
    const blob = await this.currentBlob();
    if (!blob) throw new VaultError('NO_WALLET', 'Keine Bot-Wallet vorhanden.');
    await this.verifyPasswordAndUse(password, async (seed) => {
      this.signer = await createKeyPairSignerFromPrivateKeyBytes(seed, false);
    });
    return { address: blob.address };
  }

  lock(): void {
    this.signer = null;
  }

  /** Re-checks the password (for transfers, LIVE switch, export). */
  async verifyPassword(password: string): Promise<void> {
    await this.verifyPasswordAndUse(password, async () => {});
  }

  /** Backup export (password required). */
  async exportSecret(password: string): Promise<string> {
    const blob = await this.currentBlob();
    if (!blob) throw new VaultError('NO_WALLET', 'Keine Bot-Wallet vorhanden.');
    let out = '';
    await this.verifyPasswordAndUse(password, async (seed) => {
      const full = new Uint8Array(64);
      full.set(seed, 0);
      full.set(getBase58Encoder().encode(blob.address), 32);
      out = b58(full);
      full.fill(0);
    });
    return out;
  }

  private async verifyPasswordAndUse(password: string, use: (seed: Uint8Array) => Promise<void>): Promise<void> {
    const blob = await this.currentBlob();
    if (!blob) throw new VaultError('NO_WALLET', 'Keine Bot-Wallet vorhanden.');
    const now = this.now();
    if (now < this.lockedUntil) {
      throw new VaultError('RATE_LIMITED', `Zu viele Fehlversuche. Bitte ${Math.ceil((this.lockedUntil - now) / 1000)} s warten.`);
    }
    let seed: Uint8Array;
    try {
      seed = await decryptSeed(blob, password);
    } catch (err) {
      this.failures++;
      if (this.failures >= 5) {
        this.lockedUntil = now + Math.min(15 * 60_000, 30_000 * 2 ** (this.failures - 5));
      }
      throw err;
    }
    this.failures = 0;
    try {
      // Integrity: the decrypted seed must belong to the stored address.
      const check = await createKeyPairSignerFromPrivateKeyBytes(seed, false);
      const a = Buffer.from(check.address);
      const b = Buffer.from(blob.address);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new VaultError('WRONG_PASSWORD', 'Tresor beschädigt.');
      await use(seed);
    } finally {
      seed.fill(0);
    }
  }
}
