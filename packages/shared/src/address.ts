/**
 * Address validation for the read-only main wallet.
 *
 * Security rule: the main wallet is only ever identified by its PUBLIC address.
 * Anything that looks like a seed phrase or a private key is rejected and must
 * never be stored, logged or sent anywhere.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>([...BASE58_ALPHABET].map((c, i) => [c, i]));

/** Decodes a base58 string. Returns null for characters outside the alphabet. */
export function base58Decode(input: string): Uint8Array | null {
  const bytes: number[] = [];
  for (const ch of input) {
    const value = BASE58_MAP.get(ch);
    if (value === undefined) return null;
    let carry = value;
    for (let j = 0; j < bytes.length; j++) {
      carry += (bytes[j] ?? 0) * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  for (const ch of input) {
    if (ch !== '1') break;
    leadingZeros++;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i] ?? 0;
  return out;
}

/** True if the string is a base58-encoded 32-byte public key. */
export function isValidSolanaAddress(input: string): boolean {
  if (input.length < 32 || input.length > 44) return false;
  const decoded = base58Decode(input);
  return decoded !== null && decoded.length === 32;
}

export type SecretInputKind = 'seed_phrase' | 'private_key_base58' | 'private_key_json';

const SEED_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

/**
 * Detects inputs that look like wallet secrets. Deliberately broad: a false
 * positive only costs the user a retry, a false negative could leak funds.
 */
export function detectSecretInput(raw: string): SecretInputKind | null {
  const input = raw.trim();
  if (input.length === 0) return null;

  // JSON byte array (Solana CLI keypair file format): [12,34,...] with 64 entries.
  if (input.startsWith('[')) {
    const numbers = input.slice(1, input.endsWith(']') ? -1 : undefined).split(',');
    if (numbers.length >= 32 && numbers.every((n) => /^\s*\d{1,3}\s*$/.test(n))) {
      return 'private_key_json';
    }
  }

  // Mnemonic: 12+ whitespace-separated words (also numbered lists like "1. word").
  // An address never contains whitespace, so this cannot reject a valid address.
  const words = input.split(/\s+/);
  if (words.length >= 12) return 'seed_phrase';
  // Short mnemonics in unusual formats (e.g. comma separated).
  const commaWords = input.split(/[\s,;]+/).filter((w) => w.length > 0);
  if (SEED_WORD_COUNTS.has(commaWords.length) && commaWords.every((w) => /^[a-zA-Z]+$/.test(w))) {
    return 'seed_phrase';
  }

  // Base58 private key (64 bytes => usually 87-88 characters).
  if (!/\s/.test(input) && input.length >= 80 && input.length <= 100) {
    const decoded = base58Decode(input);
    if (decoded !== null && decoded.length === 64) return 'private_key_base58';
  }
  return null;
}

export type MainWalletValidation =
  | { ok: true; address: string }
  | { ok: false; code: 'SECRET_REJECTED'; kind: SecretInputKind }
  | { ok: false; code: 'INVALID_ADDRESS' };

export function validateMainWalletInput(raw: string): MainWalletValidation {
  const kind = detectSecretInput(raw);
  if (kind !== null) return { ok: false, code: 'SECRET_REJECTED', kind };
  const address = raw.trim();
  if (!isValidSolanaAddress(address)) return { ok: false, code: 'INVALID_ADDRESS' };
  return { ok: true, address };
}
