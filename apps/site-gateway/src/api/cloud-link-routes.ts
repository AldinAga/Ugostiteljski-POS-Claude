import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import {
  CloudLinkError,
  linkToCloud,
  readCloudLink,
  type CloudLink,
  type LinkToCloudInput,
} from '../bootstrap/cloud-link.js';

export interface CloudLinkRouteDeps {
  config: Config;
  logger: Logger;
  /**
   * Called once the link is stored and the response has gone out. The gateway's workers read
   * their identity at startup, so main.ts restarts the process (its supervisor -- Docker's
   * restart policy or the Windows service -- brings it back linked).
   */
  onLinked: () => void;
  link?: (input: LinkToCloudInput) => ReturnType<typeof linkToCloud>;
  /** LicenceManager.activate: the licence step of linking, with the code the redeem returns. */
  activateLicence?: LinkToCloudInput['activateLicence'];
  /** The licence as the gateway verifies it now, for the operator page. */
  licenceStatus?: () => {
    activated: boolean;
    state: string;
    reason?: string;
    activationError: string | null;
  };
}

/**
 * The gateway half of the admin-web "connect a restaurant" wizard: status and code entry for
 * the gateway's /admin page. Both routes are admin-token only (core/device-auth.ts): linking
 * decides which tenant this box writes money events into.
 */
export function registerCloudLinkRoutes(gateway: FastifyInstance, deps: CloudLinkRouteDeps): void {
  const { config, logger } = deps;
  const link = deps.link ?? linkToCloud;
  let inFlight = false;

  function licenceSummary() {
    if (!deps.licenceStatus) return null;
    try {
      const s = deps.licenceStatus();
      return {
        activated: s.activated,
        state: s.state,
        reason: s.reason ?? null,
        activationError: s.activationError,
      };
    } catch {
      return null;
    }
  }

  function storedLink(): CloudLink | null {
    try {
      return readCloudLink(config.dataDir);
    } catch {
      return null;
    }
  }

  gateway.get('/api/cloud-link', async (_request, reply) => {
    const stored = storedLink();
    const runningIdentity = Boolean(config.DEVICE_ID && config.DEVICE_CREDENTIAL);
    return reply.send({
      linked: runningIdentity || Boolean(stored),
      // 'admin' = made through this page; 'env' = configured by hand in the environment.
      source: stored ? 'admin' : runningIdentity ? 'env' : null,
      // Stored but not yet in use: the restart after linking has not happened.
      pendingRestart: Boolean(stored && config.DEVICE_ID !== stored.deviceId),
      deviceId: config.DEVICE_ID ?? stored?.deviceId ?? null,
      deviceName: stored?.deviceName ?? null,
      locationName: stored?.locationName ?? null,
      tenantId: config.TENANT_ID ?? stored?.tenantId ?? null,
      locationId: config.LOCATION_ID ?? stored?.locationId ?? null,
      linkedAt: stored?.linkedAt ?? null,
      cloudApiUrl: config.CLOUD_API_URL ?? null,
      licence: licenceSummary(),
      employeeAssertionKeyConfigured: Boolean(config.EMPLOYEE_ASSERTION_PUBLIC_KEY),
      // A hand-set identity can be replaced by linking here; one made here cannot.
      canLink: !stored,
    });
  });

  gateway.post(
    '/api/cloud-link',
    {
      schema: {
        body: Type.Object(
          {
            code: Type.String({ minLength: 1, maxLength: 32 }),
            cloudApiUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            // Display only: the wizard's link carries the location name so this page can say
            // which restaurant it joined. The cloud's answer decides the actual location.
            locationName: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        code: string;
        cloudApiUrl?: string;
        name?: string;
        locationName?: string;
      };

      // A hand-set (env) identity may be replaced through this page; a link made here may not --
      // undoing that is an operator decision on the box (delete cloud-link.json), see README.
      // linkToCloud enforces the same with an atomic create, this is the friendly early answer.
      if (storedLink()) {
        return reply.status(409).send({
          error: { code: 'ALREADY_LINKED', message: 'Gateway je već povezan sa oblakom.' },
        });
      }
      const cloudApiUrl = body.cloudApiUrl ?? config.CLOUD_API_URL;
      if (!cloudApiUrl) {
        return reply.status(400).send({
          error: { code: 'CLOUD_LINK_FAILED', message: 'Unesite adresu oblaka.' },
        });
      }
      // One redemption at a time: a double-click would otherwise burn the code on the first
      // request and report "already used" on the second.
      if (inFlight) {
        return reply.status(409).send({
          error: { code: 'LINK_IN_PROGRESS', message: 'Povezivanje je već u toku.' },
        });
      }

      inFlight = true;
      try {
        const result = await link({
          dataDir: config.dataDir,
          cloudApiUrl,
          code: body.code,
          name: body.name?.trim() || 'Gateway',
          locationName: body.locationName?.trim() || undefined,
          appVersion: config.UPDATE_CURRENT_VERSION,
          timeoutMs: config.SYNC_REQUEST_TIMEOUT_MS,
          activateLicence: deps.activateLicence,
        });
        logger.info(
          {
            deviceId: result.link.deviceId,
            tenantId: result.link.tenantId,
            locationId: result.link.locationId,
          },
          'Gateway linked to the cloud; restarting to load the new identity'
        );
        reply.raw.once('finish', () => setTimeout(deps.onLinked, 500));
        return reply.status(201).send({
          linked: true,
          deviceId: result.link.deviceId,
          tenantId: result.link.tenantId,
          locationId: result.link.locationId,
          warnings: result.warnings,
          licenceActivated: result.licenceActivated,
          restarting: true,
        });
      } catch (err) {
        if (err instanceof CloudLinkError) {
          return reply.status(err.status).send({
            error: { code: 'CLOUD_LINK_FAILED', message: err.message },
          });
        }
        logger.error({ err }, 'Linking the gateway to the cloud failed');
        return reply.status(500).send({
          error: {
            code: 'CLOUD_LINK_FAILED',
            message: 'Povezivanje nije uspelo zbog greške na gateway-u. Pogledajte log.',
          },
        });
      } finally {
        inFlight = false;
      }
    }
  );
}
