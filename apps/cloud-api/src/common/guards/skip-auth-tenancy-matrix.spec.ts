import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SessionCookieService } from '../auth';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { OwnerActivationController } from '../../modules/auth/owner-activation.controller';
import { EmployeeController } from '../../modules/auth/employee.controller';
import { DeviceController } from '../../modules/devices/device.controller';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { EntitlementController } from '../../modules/subscription/entitlement.controller';
import { SyncController } from '../../modules/sync/sync.controller';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { SKIP_TENANCY_KEY } from './tenancy.decorator';
import { TenancyGuard } from './tenancy.guard';

type ControllerClass = new (...args: never[]) => unknown;
type HandlerMethod = (...args: never[]) => unknown;

function executionContext(controller: ControllerClass, method: HandlerMethod): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    getHandler: () => method,
    getClass: () => controller,
  } as unknown as ExecutionContext;
}

describe('@SkipAuth without @SkipTenancy route matrix', () => {
  const reflector = new Reflector();
  const jwtGuard = new JwtAuthGuard(
    reflector,
    {} as AuthTokenService,
    { recordAuthFailure: jest.fn() } as unknown as MetricsService,
    { readTenant: jest.fn() } as unknown as SessionCookieService
  );
  const tenancyGuard = new TenancyGuard(reflector);

  const routes = [
    ['POST /auth/owner-activation', OwnerActivationController, 'activate'],
    ['POST /employees/verify-pin', EmployeeController, 'verifyPin'],
    ['POST /devices/pairing-codes/redeem', DeviceController, 'redeemPairingCode'],
    ['GET /devices/trust-keys', DeviceController, 'trustKeys'],
    ['GET /entitlements/current/:tenantId', EntitlementController, 'getCurrent'],
    ['GET /entitlements/trust-keys', EntitlementController, 'listTrustKeys'],
    ['POST /entitlements/webhooks/subscription', EntitlementController, 'webhook'],
    ['POST /sync/events', SyncController, 'ingestEvent'],
  ] as const;

  it.each(routes)('%s skips both global guards after the reorder', async (_name, type, method) => {
    const handler = (type.prototype as any)[method] as HandlerMethod;
    const context = executionContext(type, handler);

    expect(reflector.getAllAndOverride(SKIP_AUTH_KEY, [handler, type])).toBe(true);
    expect(reflector.getAllAndOverride(SKIP_TENANCY_KEY, [handler, type])).toBe(true);
    await expect(jwtGuard.canActivate(context)).resolves.toBe(true);
    await expect(tenancyGuard.canActivate(context)).resolves.toBe(true);
  });
});
