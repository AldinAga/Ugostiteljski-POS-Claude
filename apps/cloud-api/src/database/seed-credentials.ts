import { pbkdf2Sync, randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';

/**
 * Credential hashing used by the seed.
 *
 * Extracted from seed.ts so it can be tested at all: seed.ts calls main() at
 * import time, so a spec importing it would try to open a Postgres connection.
 * seed-credentials.spec.ts pins these against PasswordHasherService, which is
 * the code that reads what they write — a relationship nothing else expresses,
 * and whose last disagreement produced a login form that rejected every
 * attempt while blaming the password.
 */

/**
 * Demo password for every seeded employee — this is the admin-web login.
 *
 * All three demo employees get one, not just the owner: admin-web gates on
 * role, so testing what a cashier or a waiter may NOT do needs an account for
 * each of them.
 */
export const DEMO_EMPLOYEE_PASSWORD = 'Demo!1234';

/**
 * Argon2id with PasswordHasherService's parameters (19 MiB, 2 iterations,
 * 1 degree of parallelism — the OWASP baseline that service cites).
 *
 * Every NEW hash is argon2; the legacy format below exists only because hashes
 * already written to databases must stay verifiable.
 */
export function hashPassword(plaintext: string): Promise<string> {
  return argon2.hash(plaintext, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

/**
 * PBKDF2 PIN hash in the legacy `salt:hash` format that
 * PasswordHasherService.verify() still accepts — 32 hex characters of salt, a
 * colon, 128 hex characters of hash. That exact shape is what makes the demo
 * PINs work on pos-web and kds-web (each seeded employee has their own PIN, since PINs are
 * unique per restaurant); the service tests it with a regex
 * and falls through to `return false` on anything else, silently.
 */
export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(pin, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}
