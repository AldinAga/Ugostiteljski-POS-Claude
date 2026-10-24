import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { DeviceService } from './device.service';

/** Who is on the other end of a gateway-authenticated request; set on `request.gateway`. */
export interface AuthenticatedGateway {
  id: string;
  tenantId: string;
  locationId: string | null;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Authenticates a site gateway by its own device credential (X-Device-ID / X-Device-Credential),
 * for the routes a gateway calls on behalf of the terminals behind it. These routes are
 * @SkipAuth (a gateway has no employee session), so this guard is the only authentication they
 * have: it never trusts a tenant or location from the body, it derives them from the stored
 * gateway row. Every failure is the same 401 as a wrong credential on any other device route.
 */
@Injectable()
export class GatewayDeviceAuthGuard implements CanActivate {
  constructor(private readonly devices: DeviceService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const headers = request.headers ?? {};
    request.gateway = await this.devices.authenticateGateway(
      headerValue(headers['x-device-id']),
      headerValue(headers['x-device-credential'])
    );
    return true;
  }
}
