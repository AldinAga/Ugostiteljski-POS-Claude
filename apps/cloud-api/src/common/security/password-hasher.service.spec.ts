import * as crypto from 'node:crypto';
import { PasswordHasherService } from './password-hasher.service';

/** Builds a legacy PBKDF2 "<hex salt>:<hex hash>" value, matching the pre-Argon2 format. */
function legacyPbkdf2Hash(
  plaintext: string,
  salt = crypto.randomBytes(16).toString('hex')
): string {
  const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${derived}`;
}

describe('PasswordHasherService', () => {
  let service: PasswordHasherService;

  beforeEach(() => {
    service = new PasswordHasherService();
  });

  describe('hash() — new hashes', () => {
    it('produces a self-describing Argon2id hash', async () => {
      const result = await service.hash('correct horse battery staple');
      expect(result).toMatch(/^\$argon2id\$/);
    });

    it('verifies a correct plaintext against its own hash', async () => {
      const stored = await service.hash('my-pin-1234');
      await expect(service.verify('my-pin-1234', stored)).resolves.toBe(true);
    });

    it('rejects an incorrect plaintext', async () => {
      const stored = await service.hash('my-pin-1234');
      await expect(service.verify('wrong-pin', stored)).resolves.toBe(false);
    });

    it('produces different hashes for the same input on repeated calls (random salt)', async () => {
      const a = await service.hash('same-input');
      const b = await service.hash('same-input');
      expect(a).not.toBe(b);
      await expect(service.verify('same-input', a)).resolves.toBe(true);
      await expect(service.verify('same-input', b)).resolves.toBe(true);
    });
  });

  describe('verify() — legacy PBKDF2 backward compatibility', () => {
    it('verifies a correct plaintext against an old-format "salt:hash" PBKDF2 hash', async () => {
      const stored = legacyPbkdf2Hash('legacy-password');
      await expect(service.verify('legacy-password', stored)).resolves.toBe(true);
    });

    it('rejects an incorrect plaintext against an old-format PBKDF2 hash', async () => {
      const stored = legacyPbkdf2Hash('legacy-password');
      await expect(service.verify('wrong-password', stored)).resolves.toBe(false);
    });

    it('still recognizes the legacy format shape (two hex segments separated by a colon)', () => {
      const stored = legacyPbkdf2Hash('anything');
      expect(stored).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    });
  });

  describe('verify() — malformed input', () => {
    it('rejects a malformed stored hash without throwing', async () => {
      await expect(service.verify('anything', 'not-a-valid-hash')).resolves.toBe(false);
    });

    it('rejects an empty stored hash without throwing', async () => {
      await expect(service.verify('anything', '')).resolves.toBe(false);
    });
  });
});
