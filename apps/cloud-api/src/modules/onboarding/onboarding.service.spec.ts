import { BadRequestException } from '@nestjs/common';
import { ONBOARDING_STEP_KEYS, OnboardingService } from './onboarding.service';

/**
 * Minimal db double: `select().from().where()` resolves to `rows`. It is only used for the
 * "nothing done yet" case, where the empty result IS the scenario; every claim/skip behaviour
 * that depends on SQL is proven in test/postgres/onboarding-steps.postgres.spec.ts.
 */
function dbReturning(rows: unknown[]) {
  return {
    select: () => ({ from: () => ({ where: async () => rows }) }),
    transaction: () => {
      throw new Error('a refused skip must not open a transaction');
    },
  };
}

describe('OnboardingService', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';

  it('getProgress lists all six keys pending for a new tenant', async () => {
    const service = new OnboardingService(dbReturning([]) as any);

    const progress = await service.getProgress(tenantId);

    expect(progress.steps.map((s) => s.key)).toEqual([...ONBOARDING_STEP_KEYS]);
    expect(progress.steps.every((s) => s.status === 'pending')).toBe(true);
    expect(progress.steps.every((s) => s.completedAt === null)).toBe(true);
    expect(progress.locationId).toBeNull();
    expect(progress.complete).toBe(false);
  });

  it('getProgress reads locationId from the location row and completes when every step is settled', async () => {
    const at = new Date('2026-10-19T10:00:00Z');
    const rows = ONBOARDING_STEP_KEYS.map((stepKey, i) => ({
      stepKey,
      status: i % 2 === 0 ? 'done' : 'skipped',
      resultRef: stepKey === 'location' ? 'loc-ref-1' : null,
      completedAt: at,
    }));
    const service = new OnboardingService(dbReturning(rows) as any);

    const progress = await service.getProgress(tenantId);

    expect(progress.locationId).toBe('loc-ref-1');
    expect(progress.complete).toBe(true);
    expect(progress.steps[1]).toEqual({
      key: 'stations',
      status: 'skipped',
      completedAt: at.toISOString(),
    });
  });

  it('skip refuses the location step', async () => {
    const service = new OnboardingService(dbReturning([]) as any);

    await expect(service.skip(tenantId, 'location')).rejects.toThrow(BadRequestException);
    await expect(service.skip(tenantId, 'location')).rejects.toThrow(
      'Lokal se ne može preskočiti.'
    );
  });

  it('skip refuses a key that is not a step', async () => {
    const service = new OnboardingService(dbReturning([]) as any);

    await expect(service.skip(tenantId, 'owner-pin')).rejects.toThrow(BadRequestException);
    await expect(service.skip(tenantId, '__proto__')).rejects.toThrow(BadRequestException);
  });
});
