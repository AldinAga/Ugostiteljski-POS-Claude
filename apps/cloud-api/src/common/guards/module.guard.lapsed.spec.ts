/**
 * ModuleGuard's lapsedPass, against the REAL controllers' metadata (@RequireModule on the class,
 * @AllowLapsedLicence on the handler): a genuinely expired licence (empty module set) reads the
 * kitchen board and the order, a VALID licence without the module is still refused, and the
 * marker never helps a suspended licence or a write route.
 */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { KdsController } from '../../modules/kds/kds.controller';
import { OrderController } from '../../modules/orders/order.controller';
import { ModuleGuard } from './module.guard';

const NONE_MODULES = new Set<string>();

function ctx(controller: any, handler: string, licence: unknown) {
  const request = { licence, tenantId: 't1', headers: {} };
  return {
    getHandler: () => controller.prototype[handler],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
}

function guard() {
  const g = new ModuleGuard(new Reflector(), {} as any);
  // Tiers 7/8 (tenant and location toggles) are not under test here.
  (g as any).checkOverrides = jest.fn(async () => undefined);
  return g;
}

const expired = (lapsedReadable: boolean) => ({
  state: 'EXPIRED',
  modules: NONE_MODULES,
  lapsedReadable,
});

describe('ModuleGuard lapsedPass', () => {
  it('a genuinely expired licence reads kds/board and an order (200 path)', async () => {
    await expect(guard().canActivate(ctx(KdsController, 'getBoard', expired(true)))).resolves.toBe(
      true
    );
    await expect(
      guard().canActivate(ctx(OrderController, 'findById', expired(true)))
    ).resolves.toBe(true);
  });

  it('a VALID licence that lacks the module is still refused on the same route', async () => {
    const valid = { state: 'VALID', modules: NONE_MODULES };
    await expect(guard().canActivate(ctx(KdsController, 'getBoard', valid))).rejects.toBeInstanceOf(
      ForbiddenException
    );
  });

  it('a suspended licence (EXPIRED but not lapsedReadable) is refused', async () => {
    await expect(
      guard().canActivate(ctx(KdsController, 'getBoard', expired(false)))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a suspended licence still passes the module tier on the till set (open bill), not on the kitchen board', async () => {
    await expect(
      guard().canActivate(ctx(OrderController, 'findById', expired(false)))
    ).resolves.toBe(true);
    await expect(
      guard().canActivate(ctx(KdsController, 'getBoard', expired(false)))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("a cancelled subscription (the parent's 'none') passes the module tier on the till set only", async () => {
    const cancelled = { state: 'NONE', parentNone: true, modules: new Set<string>() } as any;
    await expect(guard().canActivate(ctx(OrderController, 'findById', cancelled))).resolves.toBe(
      true
    );
    await expect(
      guard().canActivate(ctx(KdsController, 'getBoard', cancelled))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('the till marker never helps a VALID licence that lacks the module', async () => {
    const valid = { state: 'VALID', modules: NONE_MODULES };
    await expect(
      guard().canActivate(ctx(OrderController, 'findById', valid))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a write route without the marker is refused even for a genuinely expired licence', async () => {
    await expect(
      guard().canActivate(ctx(OrderController, 'create', expired(true)))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
