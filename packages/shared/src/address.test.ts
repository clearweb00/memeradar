import { describe, expect, it } from 'vitest';
import { base58Decode, detectSecretInput, isValidSolanaAddress, validateMainWalletInput } from './address.js';

const ADDR = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const WSOL = 'So11111111111111111111111111111111111111112';
// Throwaway 64-byte key (all bytes = 1), base58-encoded. Not a real wallet.
const FAKE_SECRET_B58 = '2AXDGYSE4f2sz7tvMMzyHvUfcoJmxudvdhBcmiUSo6ijwfYmfZYsKRxboQMPh3R4kUhXRVdtSXFXMheka4Rc4P2';
const FAKE_SECRET_JSON = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7) % 256));
const SEED_12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('base58Decode', () => {
  it('decodes leading zeros', () => {
    expect(base58Decode('1')).toEqual(new Uint8Array([0]));
    expect(base58Decode('11')).toEqual(new Uint8Array([0, 0]));
  });
  it('rejects characters outside the alphabet', () => {
    expect(base58Decode('0OIl')).toBeNull();
  });
  it('decodes 32-byte addresses', () => {
    expect(base58Decode(WSOL)?.length).toBe(32);
  });
});

describe('isValidSolanaAddress', () => {
  it('accepts real addresses', () => {
    expect(isValidSolanaAddress(ADDR)).toBe(true);
    expect(isValidSolanaAddress(WSOL)).toBe(true);
  });
  it('rejects garbage', () => {
    expect(isValidSolanaAddress('')).toBe(false);
    expect(isValidSolanaAddress('hello')).toBe(false);
    expect(isValidSolanaAddress(`${ADDR}x`)).toBe(false);
    expect(isValidSolanaAddress(FAKE_SECRET_B58)).toBe(false);
  });
});

describe('detectSecretInput', () => {
  it('detects seed phrases (12/24 words, numbered, comma separated)', () => {
    expect(detectSecretInput(SEED_12)).toBe('seed_phrase');
    expect(detectSecretInput(`${SEED_12} ${SEED_12}`)).toBe('seed_phrase');
    expect(detectSecretInput(SEED_12.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n'))).toBe('seed_phrase');
    expect(detectSecretInput(SEED_12.replaceAll(' ', ','))).toBe('seed_phrase');
  });
  it('detects base58 and JSON private keys', () => {
    expect(base58Decode(FAKE_SECRET_B58)?.length).toBe(64);
    expect(detectSecretInput(FAKE_SECRET_B58)).toBe('private_key_base58');
    expect(detectSecretInput(FAKE_SECRET_JSON)).toBe('private_key_json');
  });
  it('does not flag public addresses', () => {
    expect(detectSecretInput(ADDR)).toBeNull();
    expect(detectSecretInput(`  ${WSOL}  `)).toBeNull();
  });
});

describe('validateMainWalletInput', () => {
  it('returns the trimmed address', () => {
    expect(validateMainWalletInput(` ${ADDR}\n`)).toEqual({ ok: true, address: ADDR });
  });
  it('rejects secrets before address validation', () => {
    expect(validateMainWalletInput(SEED_12)).toEqual({ ok: false, code: 'SECRET_REJECTED', kind: 'seed_phrase' });
    expect(validateMainWalletInput(FAKE_SECRET_B58)).toMatchObject({ ok: false, code: 'SECRET_REJECTED' });
  });
  it('rejects invalid addresses', () => {
    expect(validateMainWalletInput('abc')).toEqual({ ok: false, code: 'INVALID_ADDRESS' });
  });
});
