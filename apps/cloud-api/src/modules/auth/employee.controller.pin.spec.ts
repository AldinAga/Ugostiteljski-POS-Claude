import 'reflect-metadata';
import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { EmployeeController } from './employee.controller';
import { SetEmployeePinDto } from './auth.dto';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * PUT /employees/:id/pin lets a manager set another employee's PIN. The tenant must come from the
 * authenticated request, never from the URL or body, and the route must carry the same permission
 * as the rest of the staff routes.
 */
describe('EmployeeController.setPin', () => {
  function controller(employees: { setPin: jest.Mock }) {
    return new EmployeeController(employees as any, {} as any, {} as any, {} as any, {} as any);
  }

  it('requires tenancy.users.manage, like every other staff route', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, EmployeeController.prototype.setPin)).toBe(
      'tenancy.users.manage'
    );
  });

  it('writes with the tenant of the authenticated request and the employee id from the URL', async () => {
    const employees = { setPin: jest.fn().mockResolvedValue(undefined) };

    await controller(employees).setPin('emp-1', { pin: '4821' }, { tenantId: 'tenant-from-jwt' });

    expect(employees.setPin).toHaveBeenCalledWith('tenant-from-jwt', 'emp-1', '4821');
  });

  it('answers with a plain confirmation, never the PIN or its hash', async () => {
    const employees = { setPin: jest.fn().mockResolvedValue(undefined) };

    const result = await controller(employees).setPin('emp-1', { pin: '4821' }, { tenantId: 't' });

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
