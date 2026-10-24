/**
 * One pairing-code format for every producer and consumer (cloud-api, the gateway's forwarding
 * page, the web apps that show or accept it). Keeping the alphabet, the length and the
 * normalisation here means a code that one side prints is always one the other side accepts.
 */

/** Human-typeable: no 0/O and no 1/I, which cannot be told apart on a till receipt or a phone. */
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 8;
/** A code is valid for 10 minutes; single-use; stored only as its SHA-256. */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Uses the Web Crypto global, which Node 20, browsers and React Native's polyfill all provide, so
 * this module needs no `node:crypto` import and can be bundled for the browser.
 *
 * `byte % 32` is unbiased only because 32 divides 256: every alphabet character is hit by exactly
 * eight byte values. Changing the alphabet length breaks that, and a test pins it.
 */
export function generatePairingCode(): string {
  const bytes = new Uint8Array(PAIRING_CODE_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return code;
}

/**
 * Strips what a person adds when typing a displayed code (spaces, hyphens) and uppercases.
 * Deliberately no `0 -> O` / `1 -> I` mapping: the alphabet holds none of 0, 1, O, I, so a mapped
 * character could never match a stored code anyway, and "helpfully" guessing would hide the typo.
 */
export function normalizeCode(input: string): string {
  return input.replace(/[\s-]+/g, '').toUpperCase();
}

export function isWellFormedCode(input: string): boolean {
  return /^[A-HJ-NP-Z2-9]{8}$/.test(normalizeCode(input));
}

/** 'K7QM3XPA' -> 'K7QM 3XPA' for display. */
export function formatCode(code: string): string {
  const half = PAIRING_CODE_LENGTH / 2;
  return `${code.slice(0, half)} ${code.slice(half)}`;
}
