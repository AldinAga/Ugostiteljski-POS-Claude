import { authenticator } from 'otplib';
import { CentralAuthTotpService } from './central-auth-totp.service';

describe('CentralAuthTotpService', () => {
  let service: CentralAuthTotpService;

  beforeEach(() => {
    service = new CentralAuthTotpService();
  });

  it('generates a base32 secret', () => {
    const secret = service.generateSecret();
    expect(typeof secret).toBe('string');
    expect(secret.length).toBeGreaterThan(10);
    expect(secret).toMatch(/^[A-Z2-7]+=*$/);
  });

  it('builds an otpauth:// URI containing the issuer and account', () => {
    const secret = service.generateSecret();
    const uri = service.buildOtpAuthUri('central-admin@ugostiteljski-pos.local', secret);
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    expect(uri).toContain(encodeURIComponent('central-admin@ugostiteljski-pos.local'));
  });

  it('verifies a currently-valid code generated from the same secret', () => {
    const secret = service.generateSecret();
    const code = authenticator.generate(secret);
    expect(service.verify(code, secret)).toBe(true);
  });

  it('rejects an incorrect code', () => {
    const secret = service.generateSecret();
    const realCode = authenticator.generate(secret);
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    expect(service.verify(wrongCode, secret)).toBe(false);
  });

  it('rejects a code generated from a different secret', () => {
    const secretA = service.generateSecret();
    const secretB = service.generateSecret();
    const codeForB = authenticator.generate(secretB);
    expect(service.verify(codeForB, secretA)).toBe(false);
  });

  it('rejects malformed input (non-6-digit) without throwing', () => {
    const secret = service.generateSecret();
    expect(service.verify('abc', secret)).toBe(false);
    expect(service.verify('12345', secret)).toBe(false);
    expect(service.verify('', secret)).toBe(false);
  });
});
