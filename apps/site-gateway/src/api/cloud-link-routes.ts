import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type Database from 'better-sqlite3';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import {
  CloudLinkError,
  getLinkState,
  isReplaceable,
  linkToCloud,
  tryBeginLink,
  readCloudLinkMeta,
  type CloudLinkMeta,
  type LinkState,
  type LinkToCloudInput,
} from '../bootstrap/cloud-link.js';
import {
  ANNOUNCE_ID_KEY,
  ANNOUNCE_SECRET_KEY,
  readAnnouncementFingerprint,
  readClaimCode,
} from '../components/announce-worker.js';
import { getLocalConfig } from '../core/local-config.js';
import { hardLockAllowlistWarning } from '../components/hard-lock-allowlist-check.js';

export interface CloudLinkRouteDeps {
  config: Config;
  logger: Logger;
  /** Holds the link state (revoked) and the announcement this gateway made. */
  db: Database.Database;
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
    clockWrong?: boolean;
    clockSkewSeconds?: number | null;
    activationError: string | null;
  };
}

/** Presented at the redeem so the cloud can bind a claimed or located code to this gateway. */
function announcement(db: Database.Database): { id: string; secret: string } | undefined {
  const id = getLocalConfig(db, ANNOUNCE_ID_KEY);
  const secret = getLocalConfig(db, ANNOUNCE_SECRET_KEY);
  return id && secret ? { id, secret } : undefined;
}

/**
 * The arguments every link made on this box shares; the code, the cloud address and the
 * operator's naming differ per caller. The POST route and main.ts's ClaimWatcher both start
 * from this, so the two paths cannot drift apart.
 */
export function baseLinkInput(
  deps: Pick<CloudLinkRouteDeps, 'config' | 'db' | 'activateLicence'>
): Omit<LinkToCloudInput, 'cloudApiUrl' | 'code' | 'name'> {
  return {
    dataDir: deps.config.dataDir,
    appVersion: deps.config.UPDATE_CURRENT_VERSION,
    timeoutMs: deps.config.SYNC_REQUEST_TIMEOUT_MS,
    activateLicence: deps.activateLicence,
    db: deps.db,
    announce: announcement(deps.db),
  };
}

/**
 * The gateway half of the admin-web "connect a restaurant" wizard: status and code entry.
 *
 * POST /api/cloud-link takes the code alone while the gateway is not linked (an unlinked box has
 * nothing to protect and no token yet); once linked it needs the service token, because linking
 * decides which tenant this box writes money events into (core/device-auth.ts). The detailed
 * status is service-token only; GET /api/setup-status is public and carries names only.
 */
export function registerCloudLinkRoutes(gateway: FastifyInstance, deps: CloudLinkRouteDeps): void {
  const { config, logger, db } = deps;
  const link = deps.link ?? linkToCloud;

  function licenceSummary() {
    if (!deps.licenceStatus) return null;
    try {
      const s = deps.licenceStatus();
      return {
        activated: s.activated,
        state: s.state,
        reason: s.reason ?? null,
        activationError: s.activationError,
        clockWrong: s.clockWrong ?? false,
        clockSkewSeconds: s.clockSkewSeconds ?? null,
      };
    } catch {
      return null;
    }
  }

  function storedLink(): CloudLinkMeta | null {
    try {
      return readCloudLinkMeta(config.dataDir);
    } catch {
      return null;
    }
  }

  // The owner's page at "/": who this gateway belongs to, in words. Public on purpose (core/
  // device-auth.ts): no ids, no credential, only names and a fingerprint of the announcement.
  gateway.get('/api/setup-status', async (_request, reply) => {
    const fileState = getLinkState(config.dataDir, db);
    // An identity set by hand in the environment is a working link without a file.
    const state: LinkState =
      fileState === 'unlinked' && config.DEVICE_ID && config.DEVICE_CREDENTIAL
        ? 'linked'
        : fileState;
    const stored = state === 'linked' ? storedLink() : null;
    const claim = state === 'linked' ? null : readClaimCode(db);
    return reply.send({
      linked: state === 'linked',
      restaurantName: stored?.restaurantName ?? null,
      locationName: stored?.locationName ?? null,
      licenceActivated: state === 'linked' ? (licenceSummary()?.activated ?? null) : null,
      state,
      // Lets the owner match this gateway to the wizard's candidate list; absent once linked.
      fingerprint: state === 'linked' ? null : readAnnouncementFingerprint(db),
      // The code the owner types into admin-web instead of an admin-generated one.
      claimCode: claim?.code ?? null,
      claimExpiresAt: claim?.expiresAt ?? null,
      // What is left by THIS gateway's clock. The page counts down from its own receive time, so
      // a phone or till whose clock is off the gateway's still shows the right minutes.
      claimExpiresInMs: claim ? Math.max(0, Date.parse(claim.expiresAt) - Date.now()) : null,
    });
  });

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
      hardLockAllowlistWarning: hardLockAllowlistWarning(config),
      employeeAssertionKeyConfigured: Boolean(config.EMPLOYEE_ASSERTION_PUBLIC_KEY),
      // A hand-set identity can be replaced by linking here; a live one made here cannot, a
      // revoked one (or one whose credential this machine cannot open) can.
      canLink: !stored || isReplaceable(getLinkState(config.dataDir, db)),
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

      // A hand-set (env) identity may be replaced through this page, and so may a link the cloud
      // revoked; a live link made here may not -- undoing that is an operator decision on the box
      // (delete cloud-link.json), see README.
      // linkToCloud enforces the same with an atomic create, this is the friendly early answer.
      if (getLinkState(config.dataDir, db) === 'linked') {
        return reply.status(409).send({
          error: { code: 'ALREADY_LINKED', message: 'Gateway je već povezan sa oblakom.' },
        });
      }
      // Without the service token the caller is anyone on the LAN who heard a code: they may not
      // choose where this gateway sends its payments (an attacker's "cloud" would answer any
      // expectedTenantId with 201) nor what it displays. Only the operator's own values count.
      const operator = request.isGatewayAdmin === true;
      const cloudApiUrl = operator
        ? (body.cloudApiUrl ?? config.CLOUD_API_URL)
        : config.CLOUD_API_URL;
      if (!cloudApiUrl) {
        return reply.status(400).send({
          error: {
            code: 'CLOUD_LINK_FAILED',
            message: operator
              ? 'Unesite adresu oblaka.'
              : 'Adresa oblaka nije podešena na ovom gateway-u. Obratite se servisu.',
          },
        });
      }
      // One redemption at a time: a double-click would otherwise burn the code on the first
      // request and report "already used" on the second.
      const releaseLink = tryBeginLink();
      if (!releaseLink) {
        return reply.status(409).send({
          error: { code: 'LINK_IN_PROGRESS', message: 'Povezivanje je već u toku.' },
        });
      }

      try {
        const result = await link({
          ...baseLinkInput(deps),
          cloudApiUrl,
          code: body.code,
          name: (operator && body.name?.trim()) || 'Gateway',
          locationName: (operator && body.locationName?.trim()) || undefined,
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
            error: {
              code: err.code ?? 'CLOUD_LINK_FAILED',
              // The setup page waits and retries on GATEWAY_MISMATCH of kind NOT_PICKED.
              ...(err.kind ? { kind: err.kind } : {}),
              message: err.message,
            },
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
        releaseLink();
      }
    }
  );
}
