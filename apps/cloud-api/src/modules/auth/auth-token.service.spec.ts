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
    expect(decoded).toEqual({ employeeId: 'emp-1', tenantId: 'tenant-1' });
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
});
