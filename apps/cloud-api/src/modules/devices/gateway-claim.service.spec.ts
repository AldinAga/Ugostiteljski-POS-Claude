import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import { AuditInterceptor } from '../audit/audit.interceptor';
import { GatewayClaimService } from './gateway-claim.service';
import { DeviceController } from './device.controller';

/**
 * Only what needs no predicate evaluation lives here. The claim race, expiry, claimed and
 * tenant/location refusals are asserted against real SQL in
 * test/postgres/gateway-claim.postgres.spec.ts.
 */
describe('GatewayClaimService (unit)', () => {
  // A drizzle-shaped chain that resolves to the given rows at the end of any call sequence.
  const chain = (rows: unknown[]): any => {
    const p: any = Promise.resolve(rows);
    const handler: ProxyHandler<any> = {
      get: (_t, prop) => (prop === 'then' ? p.then.bind(p) : () => new Proxy(() => {}, handler)),
      apply: () => new Proxy(() => {}, handler),
    };
    return new Proxy(() => {}, handler);
  };

  it('an empty or all-separator code is the shared 404 before any query runs', async () => {
    const db = { select: jest.fn(), update: jest.fn() };
    const svc = new GatewayClaimService(db, {} as any, { log: jest.fn() } as any);
    const err: any = await svc.claim('t', 'u', ' - ', 'l').catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe('Kod nije ispravan ili je istekao.');
    expect(db.select).not.toHaveBeenCalled();
  });

  it('status mints the code already bound to the announcement, in one insert', async () => {
    const db = { select: () => chain([{ claimedTenantId: 'tenant', claimedLocationId: 'loc' }]) };
    const generate = jest.fn().mockResolvedValue({ pairingCodeId: 'p', code: 'ABCDEFGH' });
    const svc = new GatewayClaimService(db, { generatePairingCode: generate } as any, {} as any);
    await expect(svc.status('ann-1', 's')).resolves.toEqual({ claimed: true, code: 'ABCDEFGH' });
    expect(generate).toHaveBeenCalledWith(
      { tenantId: 'tenant', locationId: 'loc', deviceType: 'site_gateway' },
      undefined,
      { locatedAnnounceId: 'ann-1' }
    );
  });
});

describe('gateway-claims routes and the global audit interceptor', () => {
  it('the status route is skipped by the interceptor, so its code never reaches audit_logs', () => {
    const log = jest.fn();
    const interceptor = new AuditInterceptor({ log } as any, new Reflector());
    const ctx: any = {
      getHandler: () => DeviceController.prototype.claimStatus,
      getClass: () => DeviceController,
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', url: '/devices/gateway-claims/status', headers: {} }),
      }),
    };
    interceptor
      .intercept(ctx, { handle: () => of({ claimed: true, code: 'SECRET12' }) })
      .subscribe();
    expect(log).not.toHaveBeenCalled();
  });

  it('the claim route is skipped by the interceptor: the service entry is the only record', () => {
    const log = jest.fn();
    const interceptor = new AuditInterceptor({ log } as any, new Reflector());
    const ctx: any = {
      getHandler: () => DeviceController.prototype.claimGateway,
      getClass: () => DeviceController,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          url: '/devices/gateway-claims',
          headers: {},
          tenantId: 't',
        }),
      }),
    };
    interceptor.intercept(ctx, { handle: () => of({ hostname: 'x', lanUrls: [] }) }).subscribe();
    expect(log).not.toHaveBeenCalled();
  });
});
