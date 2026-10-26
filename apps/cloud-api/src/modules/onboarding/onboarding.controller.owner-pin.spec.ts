import 'reflect-metadata';
import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OnboardingController } from './onboarding.controller';
import { SetOwnerPinDto } from './onboarding.dto';

/**
 * POST /onboarding/steps/owner_pin sets the CALLER's own PIN. It is the same PIN_TAKEN oracle as
 * PUT /employees/:id/pin, so it carries the same throttle and writes the same audit row.
 */
describe('OnboardingController.setOwnerPin', () => {
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  beforeEach(() => audit.log.mockClear());

  const request = {
    tenantId: 'tenant-1',
    employeeId: 'owner-1',
    ip: '10.0.0.7',
    headers: { 'user-agent': 'jest' },
  };

  function controller(steps: { setOwnerPin: jest.Mock }) {
    return new OnboardingController({} as any, steps as any, audit as any, {} as any);
  }

  it('is routed at the step key spelling, so the URL and the step key agree', () => {
    expect(Reflect.getMetadata('path', OnboardingController.prototype.setOwnerPin)).toBe(
      'steps/owner_pin'
    );
    expect(Reflect.getMetadata('path', OnboardingController.prototype.loadMenu)).toBe('steps/menu');
  });

  it('is rate limited exactly like PUT /employees/:id/pin', () => {
    class Reference {
      @Throttle({ default: { limit: 5, ttl: 60_000 } })
      handler() {}
    }
    const keys = Reflect.getMetadataKeys(Reference.prototype.handler);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect({
        key,
        value: Reflect.getMetadata(key, OnboardingController.prototype.setOwnerPin),
      }).toEqual({ key, value: Reflect.getMetadata(key, Reference.prototype.handler) });
    }
  });

  it("writes the authenticated caller's PIN: tenant and employee come from the request", async () => {
    const steps = { setOwnerPin: jest.fn().mockResolvedValue(undefined) };

    await controller(steps).setOwnerPin({ pin: '4821' }, request);

    expect(steps.setOwnerPin).toHaveBeenCalledWith('tenant-1', 'owner-1', '4821');
  });

  it('records the audit row, and never the PIN or its digest', async () => {
    const steps = { setOwnerPin: jest.fn().mockResolvedValue(undefined) };

    const result = await controller(steps).setOwnerPin({ pin: '4821' }, request);

    expect(result).toEqual({ updated: true });
    expect(audit.log).toHaveBeenCalledTimes(1);
    const row = audit.log.mock.calls[0][0];
    expect(row).toMatchObject({
      tenantId: 'tenant-1',
      actorType: 'employee',
      actorId: 'owner-1',
      action: 'employee.pin.set',
      resourceType: 'employee',
      resourceId: 'owner-1',
    });
    const serialised = JSON.stringify(row);
    expect(serialised).not.toContain('4821');
    expect(serialised).not.toMatch(/[0-9a-f]{64}/);
  });

  it('writes no audit row when the PIN was not set', async () => {
    const steps = { setOwnerPin: jest.fn().mockRejectedValue(new Error('PIN_TAKEN')) };

    await expect(controller(steps).setOwnerPin({ pin: '4821' }, request)).rejects.toThrow(
      'PIN_TAKEN'
    );

    expect(audit.log).not.toHaveBeenCalled();
  });

  describe('request body (global ValidationPipe, as in main.ts)', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const meta: ArgumentMetadata = { type: 'body', metatype: SetOwnerPinDto };

    it('accepts a body with only a pin', async () => {
      await expect(pipe.transform({ pin: '4821' }, meta)).resolves.toMatchObject({ pin: '4821' });
    });

    it('a body employeeId is rejected', async () => {
      const err: any = await pipe
        .transform({ pin: '4821', employeeId: 'someone-else' }, meta)
        .catch((e) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      // Names the property, so the test does not pass on the bare 400 of some other failure.
      expect(JSON.stringify(err.getResponse())).toContain('property employeeId should not exist');
    });

    it('rejects a body without a pin', async () => {
      await expect(pipe.transform({}, meta)).rejects.toThrow();
    });
  });
});
