import { MfaEncryptionService } from './mfa-encryption.service';

const TEST_KEY = 'a'.repeat(64); // 32 bytes as hex

describe('MfaEncryptionService', () => {
  const originalKey = process.env.CENTRAL_MFA_ENCRYPTION_KEY;
  const originalAppEnv = process.env.APP_ENV;

  afterEach(() => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = originalKey;
    process.env.APP_ENV = originalAppEnv;
  });

  it('encrypts and decrypts a TOTP secret round-trip', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_KEY;
    const service = new MfaEncryptionService();
    const secret = 'JBSWY3DPEHPK3PXP';
    const encrypted = service.encrypt(secret);
    expect(encrypted).not.toBe(secret);
    expect(service.decrypt(encrypted)).toBe(secret);
  });

  it('never stores the plaintext secret as a substring of the encrypted value', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_KEY;
    const service = new MfaEncryptionService();
    const secret = 'JBSWY3DPEHPK3PXP';
    const encrypted = service.encrypt(secret);
    expect(encrypted).not.toContain(secret);
  });

  it('produces a different ciphertext on each call (random IV)', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_KEY;
    const service = new MfaEncryptionService();
    const a = service.encrypt('same-secret');
    const b = service.encrypt('same-secret');
    expect(a).not.toBe(b);
  });

  it('rejects a key that does not decode to exactly 32 bytes', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = 'too-short';
    expect(() => new MfaEncryptionService()).toThrow();
  });

  it('falls back to a fixed dev key when the env var is unset outside production (dev/CI convenience)', () => {
    delete process.env.CENTRAL_MFA_ENCRYPTION_KEY;
    process.env.APP_ENV = 'development';
    expect(() => new MfaEncryptionService()).not.toThrow();
  });

  it('refuses to start with APP_ENV=production and no key set', () => {
    delete process.env.CENTRAL_MFA_ENCRYPTION_KEY;
    process.env.APP_ENV = 'production';
    expect(() => new MfaEncryptionService()).toThrow(/production/i);
  });

  it('still starts in production when a real key IS set', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_KEY;
    process.env.APP_ENV = 'production';
    expect(() => new MfaEncryptionService()).not.toThrow();
  });

  it('fails to decrypt (authentication failure) if the ciphertext is tampered with', () => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_KEY;
    const service = new MfaEncryptionService();
    const encrypted = service.encrypt('JBSWY3DPEHPK3PXP');
    const [iv, tag, data] = encrypted.split(':');
    const tamperedData = data.slice(0, -2) + (data.slice(-2) === '00' ? '01' : '00');
    const tampered = `${iv}:${tag}:${tamperedData}`;
    expect(() => service.decrypt(tampered)).toThrow();
  });
});
