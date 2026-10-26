import 'reflect-metadata';
import { OnboardingController } from './onboarding.controller';

/**
 * GET /onboarding/gateway-address is read by cashiers and kitchen staff (they see the migration
 * banner), so it has no @RequirePermission; the tenant comes from the session only.
 */
describe('OnboardingController.gatewayAddress', () => {
  it('is a GET at onboarding/gateway-address and carries no permission requirement', () => {
    const handler = OnboardingController.prototype.gatewayAddress;
    expect(Reflect.getMetadata('path', handler)).toBe('gateway-address');
    expect(Reflect.getMetadata('required-permission', handler)).toBeUndefined();
  });

  it("asks for the authenticated caller's own tenant and employee, never a client value", async () => {
    const locate = { gatewayAddress: jest.fn().mockResolvedValue({ url: 'http://10.0.0.2:3100' }) };
    const controller = new OnboardingController({} as any, {} as any, {} as any, locate as any);

    const result = await controller.gatewayAddress({
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
      query: { tenantId: 'tenant-2', locationId: 'loc-other' },
    });

    expect(locate.gatewayAddress).toHaveBeenCalledWith('tenant-1', 'emp-1');
    expect(result).toEqual({ url: 'http://10.0.0.2:3100' });
  });
});
