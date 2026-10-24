import { ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

export const THROTTLE_BY_DEVICE_KEY = 'throttleByDevice';

/**
 * Marks a route whose rate-limit bucket is the calling DEVICE rather than the caller's IP.
 * Gateways of different restaurants can sit behind one proxy and share an IP; they must not
 * share a 10-per-minute bucket. Opt-in per route on purpose: on a route that does not
 * authenticate the device, a client could rotate X-Device-ID to dodge an IP limit, so this is
 * only for routes where a guard rejects an unknown device before anything is guessed.
 */
export const ThrottleByDevice = () => SetMetadata(THROTTLE_BY_DEVICE_KEY, true);

const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BY_DEVICE = '__throttleByDevice';

/**
 * The global throttler, with one extension: on a route marked @ThrottleByDevice() the tracker is
 * the X-Device-ID header when it is present and well-formed, and the IP otherwise. Everything
 * else (limits, ttl, per-route @Throttle) is the stock behaviour.
 */
@Injectable()
export class DeviceThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const byDevice = this.reflector.getAllAndOverride<boolean>(THROTTLE_BY_DEVICE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // getTracker only receives the request, so the route's choice travels on it.
    const req = context.switchToHttp().getRequest();
    if (req) req[BY_DEVICE] = Boolean(byDevice);
    return super.canActivate(context);
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    if (req[BY_DEVICE]) {
      const id = req.headers?.['x-device-id'];
      if (typeof id === 'string' && DEVICE_ID_RE.test(id)) return `device:${id.toLowerCase()}`;
    }
    return super.getTracker(req);
  }
}
