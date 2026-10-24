import type { NestExpressApplication } from '@nestjs/platform-express';
import type { INestApplication } from '@nestjs/common';

/**
 * Makes Express believe X-Forwarded-For from the nearest `hops` proxies, so `request.ip` is the
 * real client behind a reverse proxy instead of the proxy itself.
 *
 * Only above 0, on purpose: 0 keeps today's behaviour (the header is ignored, request.ip is the
 * socket peer). Turning it on moves EVERY IP-keyed throttle bucket and the onboarding
 * announcement match to a different key, and a wrong hop count lets any client forge its own IP
 * by sending the header. Set it only after measuring the real proxy chain in front of the API.
 */
export function applyTrustProxy(app: INestApplication, hops: number): void {
  if (hops > 0) {
    (app as NestExpressApplication).set('trust proxy', hops);
  }
}
