import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, getBase58Decoder, getBase58Encoder, signBytes } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { decryptSeed, encryptSeed, FileVaultStorage, KeyVault, MemoryVaultStorage, parseSecretKey, VaultBlobSchema } from '../src/wallet/vault.js';

const PW = 'richtig-langes-passwort';

describe('vault crypto', () => {
  it('round-trips and rejects wrong passwords and any tampering', async () => {
    const seed = new Uint8Array(32).fill(7);
    const blob = await encryptSeed(seed, PW, 'Addr111');
    expect(Buffer.from(await decryptSeed(blob, PW))).toEqual(Buffer.from(seed));
    await expect(decryptSeed(blob, 'falsches-passwort-x')).rejects.toThrow('Falsches Passwort');
    const flip = (b64: string) => {
      const b = Buffer.from(b64, 'base64');
      b[0] = b[0]! ^ 1;
      return b.toString('base64');
    };
    await expect(decryptSeed({ ...blob, ct: flip(blob.ct) }, PW)).rejects.toThrow();
    await expect(decryptSeed({ ...blob, tag: flip(blob.tag) }, PW)).rejects.toThrow();
    await expect(decryptSeed({ ...blob, address: 'Addr222' }, PW)).rejects.toThrow(); // AAD binds the address
    await expect(decryptSeed({ ...blob, N: 2 ** 24 }, PW)).rejects.toThrow('Parameter'); // KDF DoS guard
  });

  it('parses base58 (64 byte) and JSON array secret keys', () => {
    const bytes = Uint8Array.from({ length: 64 }, (_, i) => i);
    expect(parseSecretKey(getBase58Decoder().decode(bytes)).seed).toEqual(bytes.slice(0, 32));
    expect(parseSecretKey(JSON.stringify([...bytes])).publicKey).toEqual(bytes.slice(32));
    expect(() => parseSecretKey('abc')).toThrow();
    expect(() => parseSecretKey('[1,2,3]')).toThrow('32 oder 64');
  });
});

describe('KeyVault', () => {
  it('creates a wallet, returns the backup once, never stores the seed in plaintext, signs after unlock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-'));
    try {
      const path = join(dir, 'vault.json');
      const v = new KeyVault(new FileVaultStorage(path));
      const { address, backupSecret } = await v.create(PW);
      expect(getBase58Encoder().encode(backupSecret)).toHaveLength(64);
      const file = readFileSync(path, 'utf8');
      VaultBlobSchema.parse(JSON.parse(file));
      expect(file).not.toContain(backupSecret);
      expect(file).not.toContain(backupSecret.slice(0, 20));
      expect(await v.status()).toEqual({ exists: true, unlocked: true, address });

      // Fresh process: locked until the password is given.
      const v2 = new KeyVault(new FileVaultStorage(path));
      expect((await v2.status()).unlocked).toBe(false);
      expect(() => v2.unlockedSigner).toThrow('gesperrt');
      await expect(v2.unlock('falsches-passwort-x')).rejects.toThrow('Falsches Passwort');
      await v2.unlock(PW);
      const signer = v2.unlockedSigner;
      expect(signer.address).toBe(address);
      // The in-memory key is non-extractable.
      expect(signer.keyPair.privateKey.extractable).toBe(false);
      const [sig] = await signer.signMessages([{ content: new Uint8Array([1, 2, 3]), signatures: {} }]);
      expect(Object.keys(sig!)).toEqual([address]);
      v2.lock();
      expect(v2.isUnlocked).toBe(false);

      // Backup export requires the password and reproduces the same secret.
      expect(await v2.exportSecret(PW)).toBe(backupSecret);
      await expect(v2.create(PW)).rejects.toThrow('bereits');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imports a separate wallet but refuses the main wallet and mismatching keys', async () => {
    const other = await generateKeyPairSigner(true);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', other.keyPair.privateKey));
    const seed = pkcs8.slice(-32);
    const full = new Uint8Array(64);
    full.set(seed);
    full.set(getBase58Encoder().encode(other.address), 32);
    const secret = getBase58Decoder().decode(full);

    const refused = new KeyVault(new MemoryVaultStorage());
    await expect(refused.import(secret, PW, [other.address])).rejects.toThrow('HAUPTWALLET');

    const wrongPub = new Uint8Array(full);
    wrongPub[40] = wrongPub[40]! ^ 1;
    await expect(new KeyVault(new MemoryVaultStorage()).import(getBase58Decoder().decode(wrongPub), PW, [])).rejects.toThrow('passt nicht');

    const v = new KeyVault(new MemoryVaultStorage());
    expect((await v.import(secret, PW, ['SomeOtherMainWallet'])).address).toBe(other.address);
    const data = new Uint8Array([9, 9]);
    const s1 = await signBytes(v.unlockedSigner.keyPair.privateKey, data);
    const s2 = await signBytes(other.keyPair.privateKey, data);
    expect(Buffer.from(s1)).toEqual(Buffer.from(s2));
  });

  it('enforces the password policy and rate-limits wrong passwords', async () => {
    let now = 0;
    const v = new KeyVault(new MemoryVaultStorage(), () => now);
    await expect(v.create('kurz')).rejects.toThrow('mindestens');
    await v.create(PW);
    v.lock();
    for (let i = 0; i < 5; i++) await expect(v.unlock(`falsch-${i}-xxxxxx`)).rejects.toThrow('Falsches');
    await expect(v.unlock(PW)).rejects.toThrow('Fehlversuche');
    now += 31_000;
    await v.unlock(PW);
    expect(v.isUnlocked).toBe(true);
  }, 30_000);
});
