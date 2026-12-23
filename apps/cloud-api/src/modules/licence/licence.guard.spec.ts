import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LicenceGuard } from './licence.guard';
import { ALLOW_LAPSED_LICENCE_KEY } from '../../common/guards/lapsed-licence.decorator';
import { resolveLicence } from './licence-state.service';
import { SKIP_LICENCE_KEY } from './skip-licence.decorator';
import { ALLOW_BLOCKED_LICENCE_KEY } from '../../common/guards/blocked-licence.decorator';

function ctx(request: any): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('LicenceGuard tenant source', () => {
  it('refuses a request with no verified tenant, ignoring a client-sent x-tenant-id header', async () => {
    const getForTenant = jest.fn();
    const guard = new LicenceGuard(new Reflector(), { getForTenant } as any);
    await expect(
      guard.canActivate(ctx({ headers: { 'x-tenant-id': 'someone-elses-tenant' } }))
    ).rejects.toBeInstanceOf(HttpException);
    expect(getForTenant).not.toHaveBeenCalled();
  });

  it('looks the licence up by request.tenantId', async () => {
    const getForTenant = jest
      .fn()
      .mockResolvedValue({ state: 'VALID', modules: new Set(), limits: {} });
    const guard = new LicenceGuard(new Reflector(), { getForTenant } as any);
    const request: any = { tenantId: 'verified', headers: { 'x-tenant-id': 'other' } };
    await expect(guard.canActivate(ctx(request))).resolves.toBe(true);
    expect(getForTenant).toHaveBeenCalledWith('verified');
    expect(request.licence.state).toBe('VALID');
  });
});

describe('LicenceGuard with @SkipLicence (GET /auth/me, GET /licence/status)', () => {
  it.each([
    ['NONE', { state: 'NONE' }],
    ['expired', { state: 'EXPIRED', reason: 'expired', lapsedReadable: true }],
    ['suspended', { state: 'EXPIRED', reason: 'suspended', lapsedReadable: false }],
    ['revoked', { state: 'EXPIRED', reason: 'revoked', lapsedReadable: false }],
  ])('lets a locked owner through when the licence is %s', async (_n, licence) => {
    const getForTenant = jest
      .fn()
      .mockResolvedValue({ modules: new Set(), limits: {}, ...licence });
    const guard = new LicenceGuard(new Reflector(), { getForTenant } as any);
    const handler: any = {};
    Reflect.defineMetadata(SKIP_LICENCE_KEY, true, handler);
    const context = {
      getHandler: () => handler,
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => ({ tenantId: 't1' }) }),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});

describe('LicenceGuard under a blocked licence (owner: the till still sees, pays and closes a bill)', () => {
  const handlerWith = (...keys: string[]) => {
    const h: any = {};
    for (const k of keys) Reflect.defineMetadata(k, true, h);
    return h;
  };
  const run = async (licence: any, handler: any) => {
    const guard = new LicenceGuard(new Reflector(), {
      getForTenant: jest.fn().mockResolvedValue(licence),
    } as any);
    const context = {
      getHandler: () => handler,
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => ({ tenantId: 't1' }) }),
    } as unknown as ExecutionContext;
    return guard.canActivate(context).catch((e) => e);
  };
  const blocked = (reason: string) => ({
    state: 'EXPIRED',
    reason,
    lapsedReadable: false,
    modules: new Set(),
    limits: {},
  });

  it.each(['suspended', 'revoked', 'cancelled', 'unknown'])(
    '%s: a route with @AllowBlockedLicence opens',
    async (reason) => {
      expect(await run(blocked(reason), handlerWith(ALLOW_BLOCKED_LICENCE_KEY))).toBe(true);
    }
  );

  it.each(['suspended', 'revoked', 'cancelled', 'unknown'])(
    '%s: a route that is only @AllowLapsedLicence (kitchen, menu, status) stays locked',
    async (reason) => {
      const err = await run(blocked(reason), handlerWith(ALLOW_LAPSED_LICENCE_KEY));
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse()).toMatchObject({ code: 'licence_blocked' });
    }
  );

  it('a route with no marker stays locked (new orders, items)', async () => {
    const err = await run(blocked('suspended'), handlerWith());
    expect(err.getStatus()).toBe(402);
  });

  it('never for a restaurant that never had a licence (NONE)', async () => {
    const err = await run(
      { state: 'NONE', modules: new Set(), limits: {} },
      handlerWith(ALLOW_BLOCKED_LICENCE_KEY, ALLOW_LAPSED_LICENCE_KEY)
    );
    expect(err.getResponse()).toMatchObject({ code: 'no_entitlement' });
  });

  it("the parent's own 'none' (how a cancelled subscription arrives): the till set opens, nothing else", async () => {
    const cancelledAsNone = { state: 'NONE', parentNone: true, modules: new Set(), limits: {} };
    expect(await run(cancelledAsNone, handlerWith(ALLOW_BLOCKED_LICENCE_KEY))).toBe(true);
    const lapsedOnly = await run(cancelledAsNone, handlerWith(ALLOW_LAPSED_LICENCE_KEY));
    expect(lapsedOnly.getResponse()).toMatchObject({ code: 'no_entitlement' });
    const unmarked = await run(cancelledAsNone, handlerWith());
    expect(unmarked.getStatus()).toBe(402);
  });

  it('a genuine expiry opens the till set too, including opening the shift', async () => {
    const expired = {
      state: 'EXPIRED',
      reason: 'expired',
      lapsedReadable: true,
      modules: new Set(),
      limits: {},
    };
    expect(await run(expired, handlerWith(ALLOW_LAPSED_LICENCE_KEY))).toBe(true);
  });

  describe('a QR guest token (request.guestTableId)', () => {
    const runGuest = async (licence: any, handler: any) => {
      const guard = new LicenceGuard(new Reflector(), {
        getForTenant: jest.fn().mockResolvedValue(licence),
      } as any);
      const context = {
        getHandler: () => handler,
        getClass: () => ({}),
        switchToHttp: () => ({
          getRequest: () => ({ tenantId: 't1', guestTableId: 'tbl1' }),
        }),
      } as unknown as ExecutionContext;
      return guard.canActivate(context).catch((e) => e);
    };

    it.each(['suspended', 'revoked', 'cancelled', 'unknown'])(
      '%s: the menu (@AllowBlockedLicence) is refused with 402 and no reason',
      async (reason) => {
        const err = await runGuest(blocked(reason), handlerWith(ALLOW_BLOCKED_LICENCE_KEY));
        expect(err.getStatus()).toBe(402);
        expect(err.getResponse()).toMatchObject({ code: 'licence_blocked' });
        expect(err.getResponse()).not.toHaveProperty('reason');
      }
    );

    it("the parent's own 'none' also refuses the guest, while the till set stays open for staff", async () => {
      const cancelledAsNone = { state: 'NONE', parentNone: true, modules: new Set(), limits: {} };
      const err = await runGuest(cancelledAsNone, handlerWith(ALLOW_BLOCKED_LICENCE_KEY));
      expect(err.getStatus()).toBe(402);
      expect(await run(cancelledAsNone, handlerWith(ALLOW_BLOCKED_LICENCE_KEY))).toBe(true);
    });

    it('a genuine expiry still lets the guest read the menu', async () => {
      const expired = {
        state: 'EXPIRED',
        reason: 'expired',
        lapsedReadable: true,
        modules: new Set(),
        limits: {},
      };
      expect(await runGuest(expired, handlerWith(ALLOW_BLOCKED_LICENCE_KEY))).toBe(true);
    });
  });
});

describe('resolveLicence: parent none versus no row', () => {
  const now = new Date('2026-12-22T10:00:00Z');
  const row = (status: string | null) =>
    ({ status, modules: [], limits: {}, currentPeriodEnd: null, graceUntil: null }) as any;
  it("marks the parent's 'none' and leaves a missing or never-checked row unmarked", () => {
    expect(resolveLicence(row('none'), now)).toMatchObject({ state: 'NONE', parentNone: true });
    expect(resolveLicence(undefined, now).parentNone).toBeUndefined();
    expect(resolveLicence(row(null), now).parentNone).toBeUndefined();
  });
});

describe('LicenceGuard 402 body', () => {
  async function refusal(licence: any) {
    const guard = new LicenceGuard(new Reflector(), {
      getForTenant: jest.fn().mockResolvedValue(licence),
    } as any);
    const err: any = await guard.canActivate(ctx({ tenantId: 't1' })).catch((e) => e);
    return { status: err.getStatus(), body: err.getResponse() };
  }
  const locked = (reason?: string) => ({
    state: 'EXPIRED',
    modules: new Set(),
    limits: {},
    reason,
  });

  it('a genuine expiry is subscription_expired / expired', async () => {
    const r = await refusal(locked('expired'));
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ code: 'subscription_expired', reason: 'expired' });
  });

  it.each(['suspended', 'revoked', 'cancelled'])(
    '%s is licence_blocked with that reason',
    async (reason) => {
      const r = await refusal(locked(reason));
      expect(r.status).toBe(402);
      expect(r.body).toMatchObject({ code: 'licence_blocked', reason });
    }
  );

  it('an EXPIRED licence with no reason fails closed as a block', async () => {
    expect((await refusal(locked(undefined))).body).toMatchObject({
      code: 'licence_blocked',
      reason: 'unknown',
    });
  });

  it('NONE stays no_entitlement with no reason', async () => {
    const r = await refusal({ state: 'NONE', modules: new Set(), limits: {} });
    expect(r.body).toMatchObject({ code: 'no_entitlement' });
    expect(r.body.reason).toBeUndefined();
  });
});
