import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthModule } from './auth.module';
import { AuthTokenService } from './auth-token.service';
import { SessionFreshnessService } from './session-freshness.service';

const dbReturning = (changedAt: Date | null, calls = { n: 0 }) =>
  ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            calls.n++;
            return changedAt ? [{ changedAt }] : [{ changedAt: null }];
          },
        }),
      }),
    }),
  }) as any;

const sec = (d: Date) => Math.floor(d.getTime() / 1000);

describe('SessionFreshnessService', () => {
  const changed = new Date('2026-12-26T10:00:30.500Z');

  it('nothing changed ever: every token is fresh, even one without an issue time', async () => {
    const svc = new SessionFreshnessService(dbReturning(null));
    expect(await svc.isStale('t', 'e', 1)).toBe(false);
    expect(await svc.isStale('t', 'e', undefined)).toBe(false);
  });

  it('a token issued before the change is stale, one issued after it is fresh', async () => {
    const svc = new SessionFreshnessService(dbReturning(changed));
    expect(await svc.isStale('t', 'e', sec(changed) - 60)).toBe(true);
    expect(await svc.isStale('t', 'e', sec(changed))).toBe(false); // same second: the login after a reset
    expect(await svc.isStale('t', 'e', sec(changed) + 5)).toBe(false);
  });

  it('a token with no issue time is stale once the account has changed', async () => {
    const svc = new SessionFreshnessService(dbReturning(changed));
    expect(await svc.isStale('t', 'e', undefined)).toBe(true);
  });

  it('reuses the answer inside the ttl and reads again after forget()', async () => {
    const calls = { n: 0 };
    const svc = new SessionFreshnessService(dbReturning(changed, calls));
    await svc.isStale('t', 'e', 1);
    await svc.isStale('t', 'e', 1);
    expect(calls.n).toBe(1);
    svc.forget('t', 'e');
    await svc.isStale('t', 'e', 1);
    expect(calls.n).toBe(2);
    svc.ttlMs = 0;
    await svc.isStale('t', 'e', 1);
    await svc.isStale('t', 'e', 1);
    expect(calls.n).toBe(4);
  });
});

describe('SessionFreshnessService generation', () => {
  it('a read that started before forget() does not put its older answer back in the cache', async () => {
    let release!: (v: any) => void;
    let calls = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => {
              calls++;
              return calls === 1
                ? new Promise((r) => (release = r))
                : Promise.resolve([{ changedAt: new Date(5_000_000) }]);
            },
          }),
        }),
      }),
    } as any;
    const svc = new SessionFreshnessService(db);
    const inFlight = svc.isStale('t', 'e', 100); // reads "never changed"
    svc.forget('t', 'e'); // a PIN reset commits meanwhile
    release([{ changedAt: null }]);
    expect(await inFlight).toBe(false);
    expect(await svc.isStale('t', 'e', 100)).toBe(true); // not served from the stale cache
    expect(calls).toBe(2);
  });
});

describe('JwtAuthGuard refuses a token issued before the last credential change', () => {
  const jwt = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
  const tokens = new AuthTokenService(jwt);
  const ctx = (request: any) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;
  const make = (sessions?: any) => {
    const metrics = { recordAuthFailure: jest.fn() } as any;
    const cookies = { readTenant: jest.fn().mockReturnValue(null) } as any;
    return {
      metrics,
      guard: new JwtAuthGuard(new Reflector(), tokens, metrics, cookies, undefined, sessions),
    };
  };
  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as any;

  it('401 with the same message as any bad token when the service says stale', async () => {
    const sessions = { isStale: jest.fn(async () => true) };
    const { guard, metrics } = make(sessions);
    const { token } = tokens.issueAccessToken('emp-1', 'tenant-1');
    const request = bearer(token);
    await expect(guard.canActivate(ctx(request))).rejects.toThrow(
      new UnauthorizedException('Invalid or expired token')
    );
    expect(sessions.isStale).toHaveBeenCalledWith('tenant-1', 'emp-1', expect.any(Number));
    expect(metrics.recordAuthFailure).toHaveBeenCalledWith('jwt', 'invalid_token');
    expect(request.employeeId).toBeUndefined(); // nothing was established for a refused token
  });

  it('lets a fresh token through', async () => {
    const { guard } = make({ isStale: jest.fn(async () => false) });
    const { token } = tokens.issueAccessToken('emp-1', 'tenant-1');
    const request = bearer(token);
    await expect(guard.canActivate(ctx(request))).resolves.toBe(true);
    expect(request.employeeId).toBe('emp-1');
  });

  it('does not ask about QR-guest tokens (they carry no staff credentials)', async () => {
    const sessions = { isStale: jest.fn(async () => true) };
    const { guard } = make(sessions);
    const { token } = tokens.issueAccessToken('qr-guest', 'tenant-1', undefined, {
      guestTableId: 'table-1',
    } as any);
    await expect(guard.canActivate(ctx(bearer(token)))).resolves.toBe(true);
    expect(sessions.isStale).not.toHaveBeenCalled();
  });
});

describe('wiring', () => {
  it('AuthModule provides and exports SessionFreshnessService (the guard takes it as optional)', () => {
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AuthModule);
    const exported: unknown[] = Reflect.getMetadata(MODULE_METADATA.EXPORTS, AuthModule);
    expect(providers).toContain(SessionFreshnessService);
    expect(exported).toContain(SessionFreshnessService);
  });
});
