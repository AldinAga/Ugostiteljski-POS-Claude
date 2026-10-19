import { BadRequestException } from '@nestjs/common';
import { FirstRunStepsService } from './first-run-steps.service';

/**
 * Input validation only: it must refuse before any transaction opens. Everything that depends on
 * SQL is proven in test/postgres/onboarding-location.postgres.spec.ts.
 */
describe('FirstRunStepsService.createLocation input', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const db = {
    transaction: () => {
      throw new Error('a refused input must not open a transaction');
    },
  };
  const service = new FirstRunStepsService(db as any, {} as any);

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

  it('refuses an input that carries neither a name nor an existing id', async () => {
    await expect(service.createLocation(tenantId, {} as any)).rejects.toBeInstanceOf(
      BadRequestException
    );
  });
});
