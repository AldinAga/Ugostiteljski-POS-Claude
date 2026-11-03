/**
 * One pairing-code format for every producer and consumer (cloud-api, the gateway's forwarding
 * page, the web apps that show or accept it). The format itself now lives in
 * @platform/onboarding, shared with the other products; this module keeps POS's existing names so
 * no caller changes. `./pairing` is the package's browser-safe entry (Web Crypto, no `node:`
 * import), which is what lets the web apps bundle it.
 */
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  DEFAULT_TTL_MS,
  formatCode,
  generateCode,
  normalizeCode,
} from '@platform/onboarding/pairing';

/** Human-typeable: no 0/O and no 1/I, which cannot be told apart on a till receipt or a phone. */
export const PAIRING_CODE_ALPHABET = CODE_ALPHABET;
export const PAIRING_CODE_LENGTH = CODE_LENGTH;
/** A code is valid for 10 minutes; single-use; stored only as its SHA-256. */
export const PAIRING_CODE_TTL_MS = DEFAULT_TTL_MS;

/** A fresh code from Web Crypto. A wrapper, not an alias: POS callers pass no random source. */
export function generatePairingCode(): string {
  return generateCode();
}

export { normalizeCode, formatCode };

const WELL_FORMED = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

/** Derived from the shared alphabet, so a code the package generates is always well formed. */
export function isWellFormedCode(input: string): boolean {
  return WELL_FORMED.test(normalizeCode(input));
}
