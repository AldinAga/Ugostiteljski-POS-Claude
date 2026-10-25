import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { DeviceService } from './device.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Authenticates the device named by the `:id` route parameter with the credential in the body,
 * for the SkipAuth routes any device calls with its own credential (heartbeat). It sets
 * `request.authDevice` to the stored row, so PrincipalThrottleGuard can key its bucket on an
 * authenticated id and the handler does not look the row up a second time.
 *
 * Every failure is the same 401 as a wrong credential; only a revoked device that presents its
 * valid credential is told so (DeviceService.authenticateDevice). A malformed id is refused here
 * rather than handed to Postgres, where it would be a 500 that tells a prober how ids are read.
 */
@Injectable()
export class DeviceCredentialAuthGuard implements CanActivate {
  constructor(private readonly devices: DeviceService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const id: unknown = request.params?.id;
    const credential: unknown = request.body?.credential;
    if (typeof id !== 'string' || !UUID_RE.test(id) || typeof credential !== 'string') {
      throw new UnauthorizedException('Invalid device credential');
    }
    request.authDevice = await this.devices.authenticateDevice(id, credential);
    return true;
  }
}
