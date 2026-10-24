import { createHmac } from 'node:crypto';

/**
 * Injection token for the secret that keys the PIN lookup digest (config `pinLookup.key`,
 * env PIN_LOOKUP_KEY).
 */
export const PIN_LOOKUP_KEY = 'PIN_LOOKUP_KEY';

/** Shortest accepted key. Shared by the config schema and the CLI scripts that read the env. */
export const PIN_LOOKUP_KEY_MIN_LENGTH = 32;

/** A PIN is 4 to 6 ASCII digits. `[0-9]`, not `\d`, so other scripts' digits are refused. */
const PIN_FORMAT = /^[0-9]{4,6}$/;

export function isValidPin(pin: unknown): pin is string {
  return typeof pin === 'string' && PIN_FORMAT.test(pin);
}

/**
 * The searchable form of a PIN. Argon2 hashes are salted, so "which employee has this PIN?" cannot
 * be asked of `pin_hash`; PIN-only login needs a deterministic value the database can index and
 * enforce as unique. A bare hash of a 4-6 digit PIN could be reversed by trying all 10^6 values, so
 * the digest is an HMAC under a server-side key that never reaches the database: a leaked table
 * alone does not reveal the PINs. The tenant id is part of the message, so equal PINs in two
 * restaurants produce different digests and neither leaks that the other uses it.
 *
 * `pin_hash` stays the credential that is verified; this digest only narrows the search to one
 * candidate row.
 */
export function pinLookup(key: string, tenantId: string, pin: string): string {
  if (typeof key !== 'string' || key.length < PIN_LOOKUP_KEY_MIN_LENGTH) {
    // Never HMAC with a weak or missing key: the digest would still look valid.
    throw new Error(
      `PIN_LOOKUP_KEY must be at least ${PIN_LOOKUP_KEY_MIN_LENGTH} characters long.`
    );
  }
  return createHmac('sha256', key).update(`${tenantId}:${pin}`).digest('hex');
}

/**
 * Reads PIN_LOOKUP_KEY from the environment for code that runs outside the Nest app (seed, demo
 * CLI), which has no ConfigService. Throws rather than falling back, because a default key would
 * make every digest it writes forgeable.
 */
export function requirePinLookupKey(
  env: { PIN_LOOKUP_KEY?: string | undefined } = process.env
): string {
  const key = env.PIN_LOOKUP_KEY;
  if (!key || key.length < PIN_LOOKUP_KEY_MIN_LENGTH) {
    throw new Error(
      `PIN_LOOKUP_KEY must be set to at least ${PIN_LOOKUP_KEY_MIN_LENGTH} characters ` +
        '(see apps/cloud-api/.env.example).'
    );
  }
  return key;
}
