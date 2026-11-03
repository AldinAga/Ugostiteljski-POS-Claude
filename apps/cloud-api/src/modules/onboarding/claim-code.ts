import * as crypto from 'node:crypto';
import { PAIRING_CODE_ALPHABET } from '@pos/contracts';

/** How long a minted claim code stays valid. Short on purpose: it is shown on a screen. */
export const CLAIM_CODE_TTL_MS = 15 * 60_000;

const CLAIM_CODE_LENGTH = 8;

/**
 * A fresh claim code: 8 characters of the pairing-code alphabet (no 0/O/1/I), drawn with
 * crypto.randomInt so every character is uniform. Only its SHA-256 is ever stored.
 */
export function generateClaimCode(): string {
  let code = '';
  for (let i = 0; i < CLAIM_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[crypto.randomInt(PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * What the owner typed, reduced to the alphabet: uppercased, with spaces, dashes and any other
 * character outside it dropped. "abcd-efgh " and "ABCD EFGH" both become "ABCDEFGH".
 */
export function normalizeClaimCode(raw: string): string {
  let out = '';
  for (const ch of raw.toUpperCase()) {
    if (PAIRING_CODE_ALPHABET.includes(ch)) out += ch;
  }
  return out;
}
