import { CallHandler, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { of } from 'rxjs';
import { CsrfInterceptor } from './csrf.interceptor';
import { CsrfService } from './csrf.service';
import { CSRF_HEADER, PROXY_IDENTITY_HEADER } from './session-auth.constants';

function context(request: any): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('CsrfInterceptor', () => {
  const csrf = new CsrfService(
    new ConfigService({
      csrf: { secret: 'csrf-test-secret' },
      corsOrigins: ['https://app.example.test'],
      proxyIdentity: {
        posWeb: { identity: 'pos-secret', origin: 'https://app.example.test' },
      },
    })
  );
  const interceptor = new CsrfInterceptor(csrf);
  const next: CallHandler = { handle: () => of({ ok: true }) };

  it('allows a cookie-authenticated mutation with trusted Origin and jti-bound token', () => {
    const result = interceptor.intercept(
      context({
        method: 'POST',
        authMethod: 'cookie',
        jti: 'session-jti',
        headers: {
          origin: 'https://app.example.test',
          [PROXY_IDENTITY_HEADER]: 'pos-secret',
          [CSRF_HEADER]: csrf.issue('session-jti'),
        },
      }),
      next
    );
    expect(result).toBeDefined();
  });

  it('rejects a cookie-authenticated mutation with a token from another session', () => {
    expect(() =>
      interceptor.intercept(
        context({
          method: 'POST',
          authMethod: 'cookie',
          jti: 'session-two',
          headers: {
            origin: 'https://app.example.test',
            [PROXY_IDENTITY_HEADER]: 'pos-secret',
            [CSRF_HEADER]: csrf.issue('session-one'),
          },
        }),
        next
      )
    ).toThrow(ForbiddenException);
  });

  it.each([
    ['safe cookie GET', { method: 'GET', authMethod: 'cookie', headers: {} }],
    ['Bearer mutation', { method: 'POST', authMethod: 'bearer', headers: {} }],
    ['unauthenticated webhook', { method: 'POST', headers: {} }],
  ])('does not CSRF-gate %s', (_name, request) => {
    expect(() => interceptor.intercept(context(request), next)).not.toThrow();
  });
});
