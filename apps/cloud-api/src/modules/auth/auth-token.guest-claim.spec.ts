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
});
