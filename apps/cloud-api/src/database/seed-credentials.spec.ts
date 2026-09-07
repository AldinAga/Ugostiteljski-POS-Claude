import { PasswordHasherService } from '../common/security/password-hasher.service';
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from './seed-credentials';

/**
 * The seed writes credential hashes; PasswordHasherService reads them. Those
 * are two files with no reference between them, and when they disagreed the
 * symptom gave nothing away: the admin-web login form rendered, every attempt
 * was rejected, and the message said "wrong email or password" — pointing at
 * the credentials rather than at a `password_hash` column the seed never
 * filled.
 *
 * This spec is the reference between them. It is also why the hashing lives in
 * its own module: seed.ts calls main() at import time, so a spec that imported
 * it would try to open a Postgres connection.
 */
describe('seed credentials are verifiable by the service that reads them', () => {
  const hasher = new PasswordHasherService();

  it('produces an employee password hash the hasher accepts', async () => {
    const stored = await hashPassword(DEMO_EMPLOYEE_PASSWORD);
    await expect(hasher.verify(DEMO_EMPLOYEE_PASSWORD, stored)).resolves.toBe(true);
  });

  it('rejects a wrong password against that hash', async () => {
    const stored = await hashPassword(DEMO_EMPLOYEE_PASSWORD);
    await expect(hasher.verify('not-the-password', stored)).resolves.toBe(false);
  });

  it('produces argon2id for new hashes, not the legacy format', async () => {
    // The legacy PBKDF2 format stays readable for hashes already sitting in
    // databases, but anything newly written must be argon2 — the same split
    // PasswordHasherService documents.
    expect(await hashPassword('x')).toMatch(/^\$argon2id\$/);
  });

  it('salts each call, so two employees never share a stored hash', async () => {
    const [a, b] = await Promise.all([
      hashPassword(DEMO_EMPLOYEE_PASSWORD),
      hashPassword(DEMO_EMPLOYEE_PASSWORD),
    ]);
    expect(a).not.toBe(b);
  });

  it('produces a PIN hash the hasher still accepts through its legacy path', async () => {
    const stored = hashPin('1234');
    // The exact shape PasswordHasherService.isLegacyPbkdf2Hash() tests for.
    // Off by one hex character and verify() falls through to `return false`,
    // silently, for every employee in the seeded database.
    expect(stored).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    await expect(hasher.verify('1234', stored)).resolves.toBe(true);
    await expect(hasher.verify('9999', stored)).resolves.toBe(false);
  });
});
