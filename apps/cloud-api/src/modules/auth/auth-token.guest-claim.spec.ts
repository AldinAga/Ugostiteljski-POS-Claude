import { JwtService } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';

describe('AuthTokenService guest table claim', () => {
  const service = new AuthTokenService(new JwtService({ secret: 'guest-claim-test' }));

  it('round-trips guestTableId through verifyAccessToken', () => {
    const { token } = service.issueAccessToken('emp-guest', 'tenant-1', 600, {
      guestTableId: 'table-7',
    });
    expect(service.verifyAccessToken(token)?.guestTableId).toBe('table-7');
  });

  it('leaves staff tokens without a guestTableId', () => {
    const { token } = service.issueAccessToken('emp-1', 'tenant-1');
    const decoded = service.verifyAccessToken(token);
    expect(decoded).not.toBeNull();
    expect(decoded).not.toHaveProperty('guestTableId');
  });

  // A second scan of the same QR is a second guest session with its own token (jti), not the first
  // one again. guest-web ties the remembered order to the token, so this is why a re-scan loses it.
  it('issues a different token on every call for the same table', () => {
    const issue = () =>
      service.issueAccessToken('emp-guest', 'tenant-1', 600, { guestTableId: 'table-7' });
    const a = issue();
    const b = issue();
    expect(a.token).not.toBe(b.token);
    expect(service.verifyAccessToken(a.token)?.jti).not.toBe(
      service.verifyAccessToken(b.token)?.jti
    );
    expect(service.verifyAccessToken(b.token)?.guestTableId).toBe('table-7');
  });
});
