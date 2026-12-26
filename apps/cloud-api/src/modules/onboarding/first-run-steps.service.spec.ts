import { BadRequestException } from '@nestjs/common';
import { FirstRunStepsService } from './first-run-steps.service';

/**
 * Input validation only: it must refuse before any transaction opens. Everything that depends on
 * SQL is proven in test/postgres/onboarding-location.postgres.spec.ts.
 */
describe('FirstRunStepsService.setOwnerPin', () => {
  it("keeps the owner's session: the first PIN is not a reset", async () => {
    const tx = {};
    const db = { transaction: async (fn: any) => fn(tx) };
    const setPin = jest.fn(async () => undefined);
    const service = new FirstRunStepsService(
      db as any,
      { claimStep: jest.fn(async () => true) } as any,
      { setPin } as any
    );
    await service.setOwnerPin('t1', 'e1', '4821');
    expect(setPin).toHaveBeenCalledWith('t1', 'e1', '4821', tx, { keepSessions: true });
  });
});

describe('FirstRunStepsService.createLocation input', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const db = {
    transaction: () => {
      throw new Error('a refused input must not open a transaction');
    },
  };
  const service = new FirstRunStepsService(db as any, {} as any, {} as any);

  it('refuses a blank name', async () => {
    await expect(service.createLocation(tenantId, { name: '   ' })).rejects.toBeInstanceOf(
      BadRequestException
    );
  });

  it('refuses an existing-location id that is not a uuid', async () => {
    await expect(
      service.createLocation(tenantId, { useExistingLocationId: 'nije-uuid' })
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['direct', { code: '23505' }],
    ['wrapped in cause', { cause: { code: '23505' } }],
  ])('turns a 23505 (%s) into a Serbian conflict instead of a 500', async (_label, err) => {
    const failing = { transaction: () => Promise.reject(err) };
    const svc = new FirstRunStepsService(failing as any, {} as any, {} as any);

    await expect(svc.createLocation(tenantId, { name: 'Lokal' })).rejects.toThrow(
      'Lokal je upravo napravljen drugim putem. Pokušajte ponovo.'
    );
  });

  it('lets any other database error through unchanged', async () => {
    const boom = new Error('veza prekinuta');
    const failing = { transaction: () => Promise.reject(boom) };
    const svc = new FirstRunStepsService(failing as any, {} as any, {} as any);

    await expect(svc.createLocation(tenantId, { name: 'Lokal' })).rejects.toBe(boom);
  });

  it('refuses an input that carries neither a name nor an existing id', async () => {
    await expect(service.createLocation(tenantId, {} as any)).rejects.toBeInstanceOf(
      BadRequestException
    );
  });
});
