import 'reflect-metadata';
import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { EmployeeController } from './employee.controller';
import { PinAttemptLimiter } from './pin-attempt-limiter';
import { SetEmployeePinDto } from './auth.dto';
import { Throttle } from '@nestjs/throttler';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * PUT /employees/:id/pin lets a manager set another employee's PIN. The tenant must come from the
 * authenticated request, never from the URL or body, and the route must carry the same permission
 * as the rest of the staff routes.
 */
describe('EmployeeController.setPin', () => {
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  beforeEach(() => audit.log.mockClear());

  function controller(employees: { setPin: jest.Mock }) {
    return new EmployeeController(
      employees as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      audit as any,
      {} as any,
      new PinAttemptLimiter(),
      {} as any
    );
  }

  it('is rate limited like verify-pin, so it cannot be used to probe which PINs are taken', () => {
    class Reference {
      @Throttle({ default: { limit: 5, ttl: 60_000 } })
      handler() {}
    }
    const keys = Reflect.getMetadataKeys(Reference.prototype.handler);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect({ key, value: Reflect.getMetadata(key, EmployeeController.prototype.setPin) }).toEqual(
        {
          key,
          value: Reflect.getMetadata(key, Reference.prototype.handler),
        }
      );
    }
  });

  describe('audit row', () => {
    const request = {
      tenantId: 'tenant-1',
      employeeId: 'manager-1',
      ip: '10.0.0.7',
      headers: { 'user-agent': 'jest' },
    };

    it('records who changed whose PIN in which restaurant, and never the PIN or its digest', async () => {
      const employees = { setPin: jest.fn().mockResolvedValue(undefined) };

      await controller(employees).setPin('emp-9', { pin: '4821' }, request);

      expect(audit.log).toHaveBeenCalledTimes(1);
      const row = audit.log.mock.calls[0][0];
      expect(row).toMatchObject({
        tenantId: 'tenant-1',
        actorType: 'employee',
        actorId: 'manager-1',
        action: 'employee.pin.set',
        resourceType: 'employee',
        resourceId: 'emp-9',
      });
      const serialised = JSON.stringify(row);
      expect(serialised).not.toContain('4821');
      expect(serialised).not.toMatch(/[0-9a-f]{64}/);
    });

    it('writes no row when the PIN was not set', async () => {
      const employees = { setPin: jest.fn().mockRejectedValue(new Error('PIN_TAKEN')) };

      await expect(controller(employees).setPin('emp-9', { pin: '4821' }, request)).rejects.toThrow(
        'PIN_TAKEN'
      );

      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  it('requires tenancy.users.manage, like every other staff route', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, EmployeeController.prototype.setPin)).toBe(
      'tenancy.users.manage'
    );
  });

  it('writes with the tenant of the authenticated request and the employee id from the URL', async () => {
    const employees = { setPin: jest.fn().mockResolvedValue(undefined) };

    await controller(employees).setPin(
      'emp-1',
      { pin: '4821' },
      { tenantId: 'tenant-from-jwt', headers: {} }
    );

    expect(employees.setPin).toHaveBeenCalledWith('tenant-from-jwt', 'emp-1', '4821');
  });

  it('answers with a plain confirmation, never the PIN or its hash', async () => {
    const employees = { setPin: jest.fn().mockResolvedValue(undefined) };

    const result = await controller(employees).setPin(
      'emp-1',
      { pin: '4821' },
      { tenantId: 't', headers: {} }
    );

    expect(result).toEqual({ updated: true });
  });

  describe('request body', () => {
    // main.ts runs this exact pipe globally.
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const meta: ArgumentMetadata = { type: 'body', metatype: SetEmployeePinDto };

    it('accepts a body with only a pin', async () => {
      await expect(pipe.transform({ pin: '4821' }, meta)).resolves.toMatchObject({ pin: '4821' });
    });

    it('rejects a body that tries to name a tenant', async () => {
      await expect(
        pipe.transform({ pin: '4821', tenantId: '11111111-1111-4111-8111-111111111111' }, meta)
      ).rejects.toThrow();
    });

    it('rejects a body without a pin', async () => {
      await expect(pipe.transform({}, meta)).rejects.toThrow();
    });
  });
});
