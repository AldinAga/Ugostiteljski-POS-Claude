import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CsrfService } from './csrf.service';
import { CSRF_HEADER, PROXY_IDENTITY_HEADER } from './session-auth.constants';

describe('CsrfService', () => {
  const service = new CsrfService(
    new ConfigService({
      csrf: { secret: 'csrf-test-secret' },
      corsOrigins: ['https://pos.example.test'],
      proxyIdentity: {
        posWeb: { identity: 'pos-secret', origin: 'https://pos.example.test' },
      },
    })
  );

  it('is deterministic for one session and binds the signed value to its jti', () => {
    const token = service.issue('jti-one');
    expect(service.issue('jti-one')).toBe(token);
    expect(service.verify(token, 'jti-one')).toBe(true);
    expect(service.verify(token, 'jti-two')).toBe(false);
  });

  it('rejects a tampered value', () => {
    const token = service.issue('jti-one');
    expect(service.verify(`${token.slice(0, -1)}x`, 'jti-one')).toBe(false);
  });

  it('requires both a trusted Origin and the matching CSRF header', () => {
    const token = service.issue('jti-one');
    expect(() =>
      service.assertRequest(
        {
          headers: {
            origin: 'https://pos.example.test',
            [PROXY_IDENTITY_HEADER]: 'pos-secret',
            [CSRF_HEADER]: token,
          },
        } as any,
        'jti-one'
      )
    ).not.toThrow();

    expect(() =>
      service.assertRequest(
        {
          headers: {
            origin: 'https://evil.example',
            [PROXY_IDENTITY_HEADER]: 'pos-secret',
            [CSRF_HEADER]: token,
          },
        } as any,
        'jti-one'
      )
    ).toThrow(ForbiddenException);
  });
});
