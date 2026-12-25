import { JwtService } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';

describe('AuthTokenService', () => {
  let service: AuthTokenService;

  beforeEach(() => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    service = new AuthTokenService(jwtService);
  });

  it('issues a token that verifies back to the same employeeId/tenantId', () => {
    const { token, expiresIn } = service.issueAccessToken('emp-1', 'tenant-1');
    expect(typeof token).toBe('string');
    expect(expiresIn).toBe(900);
    const decoded = service.verifyAccessToken(token);
    expect(decoded).toMatchObject({
      employeeId: 'emp-1',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: expect.any(String),
    });
  });

  it('hands the JWT issue time (iat, whole seconds) through verifyAccessToken', () => {
    const before = Math.floor(Date.now() / 1000);
    const { token } = service.issueAccessToken('emp-1', 'tenant-1');
    const iat = service.verifyAccessToken(token)?.iat;
    expect(typeof iat).toBe('number');
    expect(iat).toBeGreaterThanOrEqual(before);
    expect(iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it('returns null for a tampered token', () => {
    const { token } = service.issueAccessToken('emp-1', 'tenant-1');
    const tampered = token.slice(0, -2) + 'xx';
    expect(service.verifyAccessToken(tampered)).toBeNull();
  });

  it('returns null for garbage input', () => {
    expect(service.verifyAccessToken('not-a-jwt')).toBeNull();
  });

  it('returns null for an expired token', () => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    const shortLivedService = new AuthTokenService(jwtService);
    const token = jwtService.sign(
      { employeeId: 'emp-1', tenantId: 'tenant-1' },
      { expiresIn: '0s' }
    );
    // give the clock a moment to pass the 0s expiry
    return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
      expect(shortLivedService.verifyAccessToken(token)).toBeNull();
    });
  });

  it('accepts a legacy untyped token as an implicit access token during transition', () => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    const legacy = jwtService.sign({ employeeId: 'emp-1', tenantId: 'tenant-1' });
    const decoded = service.verifyAccessToken(legacy);
    expect(decoded).toMatchObject({ tokenType: 'access', legacy: true });
    expect(decoded?.jti).toMatch(/^legacy:/);
  });

  it('rejects typed non-access tokens on the access verification path', () => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    for (const tokenType of ['ws-ticket', 'mfa-pending'] as const) {
      const token = jwtService.sign({
        employeeId: 'emp-1',
        tenantId: 'tenant-1',
        tokenType,
        jti: `jti-${tokenType}`,
      });
      expect(service.verifyAccessToken(token)).toBeNull();
    }
  });
});
