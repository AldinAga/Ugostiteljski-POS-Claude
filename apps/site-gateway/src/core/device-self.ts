import type { FastifyInstance } from 'fastify';

/**
 * `GET /api/pairing/self`: "which device is this credential, and what kind".
 *
 * The till (/kasa/) and the kitchen screen (/kuhinja/) are served from this gateway's one origin,
 * so they share one localStorage. Bundles before the per-app split kept the credential under keys
 * both apps used, and nothing stored with it said whose it was. A newer bundle finding such a
 * credential asks here before it takes it, so a till never adopts a kitchen screen's credential
 * or the other way round (utils/legacyCredential.ts in pos-web and kds-web).
 *
 * Authenticated by the default-deny hook (core/device-auth.ts) like every route not listed as
 * open, so it tells a caller only about the credential the caller already holds. Read-only, no
 * credential or digest in the answer. `deviceType` is the stored type, null for an older untyped
 * row: the caller must not guess from null.
 */
export const DEVICE_SELF_PATH = '/api/pairing/self';

export function registerDeviceSelfRoute(gateway: FastifyInstance): void {
  gateway.get(DEVICE_SELF_PATH, async (request, reply) => {
    const device = request.device;
    if (!device) {
      // Unreachable through the hook; fail closed with its uniform answer.
      return reply.status(401).send({
        error: {
          code: 'DEVICE_UNAUTHORIZED',
          message: 'Valid X-Device-ID and X-Device-Credential headers are required',
        },
      });
    }
    return reply.send({ device: { id: device.id, deviceType: device.deviceType ?? null } });
  });
}
