import { randomBytes } from 'crypto';
import type Database from 'better-sqlite3';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import { hashCredential } from '@platform/onboarding/pairing/node';
import { generateDeviceCredential, sha256Hex, timingSafeEqualHex } from '../core/device-auth.js';
import type { TerminalClaim } from './cloud-terminal-claim.js';

export interface PairedDevice {
  id: string;
  siteId: string;
  name: string | null;
  tenantId: string | null;
  locationId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * One answer for every refused adoption (unknown, revoked, malformed, another kind of screen):
 * nothing tells them apart. The wire code stays INVALID_CODE because shipped apps match on it.
 */
export const INVALID_CODE_OUTCOME = {
  ok: false,
  status: 400,
  code: 'INVALID_CODE',
  message: 'Uređaj nije prepoznat. Zatražite odobrenje ponovo.',
} as const;

const LOCAL_STORE_FAILED_OUTCOME = {
  ok: false,
  status: 500,
  code: 'LOCAL_STORE_FAILED',
  message:
    'Uređaj je odobren, ali nije sačuvan na gateway-u. Zamolite menadžera da ukloni uređaj u Upravljanju lokalom → Povezivanje restorana, pa zatražite odobrenje ponovo.',
} as const;

export type CloudRedeemOutcome =
  | {
      ok: true;
      device: PairedDevice;
      /** Plaintext, returned exactly once; only its SHA-256 is stored. */
      credential: string;
      locatorToken: string;
      deviceType: 'pos' | 'kds';
      kitchenStationId: string | null;
    }
  | {
      ok: false;
      status: 400 | 429 | 500 | 502 | 503;
      code: string;
      message: string;
      /** The refusal says the TOKEN was wrong: it counts toward the guessing limiter. */
      countsAsFailure?: boolean;
      retryAfterSeconds?: number;
    };

interface DeviceRow {
  id: string;
  site_id: string;
  name: string | null;
  tenant_id: string | null;
  location_id: string | null;
  status: string | null;
  created_at: string;
  updated_at: string;
}

/** Row -> API shape. `credential_hash` is deliberately never projected out of this module. */
function toPairedDevice(row: DeviceRow): PairedDevice {
  return {
    id: row.id,
    siteId: row.site_id,
    name: row.name,
    tenantId: row.tenant_id ?? null,
    locationId: row.location_id ?? null,
    status: row.status ?? 'active',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * The gateway's local record of its tills and kitchen screens.
 *
 * A terminal arrives one of two ways, both through an approved pairing request: the owner approved
 * it in the cloud (storeCloudTerminal), or a manager approved it on a till while the internet was
 * down (mintLocalTerminal). Either way its credential is minted here, once. Typed pairing codes
 * (the gateway's own 6-digit ones and the cloud's 8-character ones) are retired.
 */
export class DevicePairingService {
  private db: Database.Database;
  private config: Config;
  private logger: Logger;
  private siteId: string;

  constructor(config: Config, db: Database.Database, logger: Logger) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.siteId = config.SITE_ID ?? config.DEVICE_ID ?? 'site-' + randomBytes(4).toString('hex');

    this.dropRetiredCodes();
  }

  /**
   * Stores a terminal this gateway pairs on its own, with no cloud call: a waiting device a
   * manager approved on a till while the internet was down. Origin 'local' is
   * what makes it offline-paired: the heartbeat reports it as such and the cloud registers it
   * under this very id (components/terminal-report.ts). Synchronous, so a caller can run it
   * inside the transaction that claims what it is minted for.
   *
   * `deviceId` must be a UUID: the cloud only accepts UUIDs for an offline-paired terminal (the
   * heartbeat report counts anything else as legacy and never links it).
   */
  mintLocalTerminal(input: {
    deviceId: string;
    deviceType: 'pos' | 'kds';
    name: string;
    /** The verified employee who approved it on a till; reported to the cloud's audit log. */
    approvedByEmployeeId?: string | null;
  }): {
    device: PairedDevice;
    credential: string;
  } {
    const { deviceId } = input;
    const now = new Date().toISOString();

    // Mint the inbound credential HERE and nowhere else -- this is the only moment the
    // plaintext exists. Only its digest is stored (see core/device-auth.ts). Before this
    // change the gateway paired devices and then had nothing to authenticate them with, which
    // is exactly why every inbound route was open.
    const credential = generateDeviceCredential();
    const tenantId = this.config.TENANT_ID ?? null;
    const locationId = this.config.LOCATION_ID ?? null;

    this.db
      .prepare(
        `INSERT INTO device
           (id, site_id, name, credential_hash, tenant_id, location_id, status,
            device_type, origin, approved_by_employee_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'local', ?, ?, ?)`
      )
      .run(
        deviceId,
        this.siteId,
        input.name,
        hashCredential(credential),
        tenantId,
        locationId,
        input.deviceType,
        input.approvedByEmployeeId ?? null,
        now,
        now
      );

    // deviceId and deviceType only -- never the credential or its digest.
    this.logger.info({ deviceId, deviceType: input.deviceType }, 'Device paired successfully');
    if (!tenantId) {
      this.logger.error(
        { deviceId },
        'Device paired while TENANT_ID is unset: it will NOT be able to authenticate. Set TENANT_ID on the gateway host and re-pair.'
      );
    }
    return {
      device: {
        id: deviceId,
        siteId: this.siteId,
        name: input.name,
        tenantId,
        locationId,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      credential,
    };
  }

  /**
   * Stores a terminal the cloud registered under this gateway (an owner's approval) and mints
   * its credential. Synchronous: the row exists before this returns, so a
   * caller that acknowledges anything to the cloud afterwards only acknowledges what is stored.
   */
  storeCloudTerminal(claim: TerminalClaim, typedName?: string): CloudRedeemOutcome {
    // The gateway is bound to one tenant and location. The cloud derives both from the gateway's
    // own row, so a different one is a cloud fault; storing it would put a foreign terminal on
    // this gateway. The cloud terminal already exists, so its id is logged for revocation.
    if (
      (this.config.TENANT_ID && claim.tenantId !== this.config.TENANT_ID) ||
      (this.config.LOCATION_ID && claim.locationId !== this.config.LOCATION_ID)
    ) {
      this.logger.error(
        { cloudDeviceId: claim.deviceId },
        'The cloud returned a terminal for another tenant or location than this gateway; nothing was stored. Revoke this cloud device'
      );
      return {
        ok: false,
        status: 502,
        code: 'CLOUD_CLAIM_MISMATCH',
        message:
          'Oblak je vratio uređaj za drugi lokal. Zamolite menadžera da ukloni uređaj u Upravljanju lokalom → Povezivanje restorana, pa zatražite odobrenje ponovo.',
      };
    }
    const now = new Date().toISOString();
    const credential = generateDeviceCredential();
    const name = claim.name?.trim() || typedName?.trim() || claim.deviceType.toUpperCase();

    try {
      // A plain INSERT on purpose: the id is the cloud's, and a row that already holds it is a
      // terminal that is paired and working. REPLACE / UPSERT would silently swap its credential
      // and lock it out; the primary key refuses instead.
      this.db
        .prepare(
          `INSERT INTO device
             (id, site_id, name, credential_hash, tenant_id, location_id, status,
              device_type, origin, cloud_device_id, locator_hash, kitchen_station_id,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'cloud', ?, ?, ?, ?, ?)`
        )
        .run(
          claim.deviceId,
          this.siteId,
          name,
          hashCredential(credential),
          claim.tenantId,
          claim.locationId,
          claim.deviceType,
          claim.deviceId,
          // Only the digest: the token itself stays with the terminal (see adoptByLocator).
          sha256Hex(claim.locatorToken),
          claim.kitchenStationId ?? null,
          now,
          now
        );
    } catch (err) {
      this.logger.error(
        { cloudDeviceId: claim.deviceId, err },
        'A terminal was registered at the cloud but could not be stored on the gateway; revoke this cloud device'
      );
      return LOCAL_STORE_FAILED_OUTCOME;
    }

    this.logger.info(
      { deviceId: claim.deviceId, deviceType: claim.deviceType },
      'Terminal paired through the cloud'
    );
    return {
      ok: true,
      device: {
        id: claim.deviceId,
        siteId: this.siteId,
        name,
        tenantId: claim.tenantId,
        locationId: claim.locationId,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      },
      credential,
      locatorToken: claim.locatorToken,
      deviceType: claim.deviceType,
      kitchenStationId: claim.kitchenStationId ?? null,
    };
  }

  /**
   * A terminal the cloud registered proves who it is with its locator token after the
   * gateway's address changed (the browser's storage is per origin, so the new address holds no
   * credential). The row is found by the token's digest, the digests are compared in constant
   * time, and the credential is ROTATED: the old one, wherever it still sits, stops working.
   *
   * Unknown, revoked and malformed all answer the same refusal as an invalid code, so the route
   * tells a guesser nothing. The token is never logged. Offline-approved terminals never received
   * a token, so they have no locator_hash and cannot adopt: they ask to be approved again.
   */
  adoptByLocator(locatorToken: unknown, expectedType: unknown): CloudRedeemOutcome {
    const refused = { ...INVALID_CODE_OUTCOME, countsAsFailure: true } as const;
    // The screen says which kind it is: a till must never
    // take over a kitchen screen's identity (or the reverse). Required, and checked BEFORE the
    // credential rotates, so a wrong kind leaves the real device working.
    if (expectedType !== 'pos' && expectedType !== 'kds') return refused;
    // The cloud mints the token as 32 random bytes in lowercase hex and hashes it as is.
    if (typeof locatorToken !== 'string' || !/^[0-9a-f]{64}$/.test(locatorToken)) {
      return refused;
    }
    const digest = sha256Hex(locatorToken);
    const row = this.db
      .prepare(
        `SELECT * FROM device
         WHERE locator_hash = ? AND status = 'active' AND origin = 'cloud'
           AND credential_hash IS NOT NULL
         LIMIT 1`
      )
      .get(digest) as
      | (DeviceRow & {
          locator_hash: string;
          credential_hash: string;
          device_type: string | null;
          kitchen_station_id: string | null;
        })
      | undefined;
    if (!row || !timingSafeEqualHex(row.locator_hash, digest)) {
      this.logger.warn('A terminal adoption was refused (unknown or revoked locator)');
      return refused;
    }
    if (row.device_type !== expectedType) {
      this.logger.warn('A terminal adoption was refused (the screen is of another kind)');
      return refused;
    }

    // A claim, not a read-then-write: the UPDATE only lands while the row is still active and
    // still holds the credential read above, so two adoptions at once give one credential.
    const credential = generateDeviceCredential();
    const now = new Date().toISOString();
    const changed = this.db
      .prepare(
        `UPDATE device SET credential_hash = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND locator_hash = ? AND credential_hash = ?`
      )
      .run(hashCredential(credential), now, row.id, digest, row.credential_hash).changes;
    if (changed !== 1) return refused;

    this.logger.info(
      { deviceId: row.id, deviceType: row.device_type },
      'Terminal adopted on a new gateway address; its credential was rotated'
    );
    return {
      ok: true,
      device: toPairedDevice({ ...row, updated_at: now }),
      credential,
      locatorToken,
      deviceType: row.device_type,
      kitchenStationId: row.kitchen_station_id ?? null,
    };
  }

  async getPairedDevices(): Promise<PairedDevice[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM device WHERE site_id = ? AND (status IS NULL OR status != 'revoked')
         ORDER BY created_at ASC`
      )
      .all(this.siteId) as DeviceRow[];

    return rows.map(toPairedDevice);
  }

  /**
   * Revokes a device instead of DELETEing its row. A deleted row loses the audit trail of what
   * was paired at this site, and (more importantly) the auth path must be able to distinguish
   * "revoked" from "unknown" for logging while still returning the same uniform 401 on the wire.
   * The credential digest is cleared as well, so the terminal's copy is dead immediately even
   * if the row were ever un-revoked by hand.
   */
  async removeDevice(deviceId: string): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE device SET status = 'revoked', revoked_at = datetime('now'),
           credential_hash = NULL, updated_at = datetime('now')
         WHERE id = ? AND (status IS NULL OR status != 'revoked')`
      )
      .run(deviceId);
    const success = (result.changes ?? 0) > 0;
    if (success) {
      this.logger.info({ deviceId }, 'Device revoked (unpaired)');
    }
    return success;
  }

  /**
   * Revokes every terminal of this gateway at once, the way removeDevice revokes one: status,
   * timestamp and a cleared credential digest. Used when the cloud revoked the gateway itself
   * (it was replaced): the cloud's cascade already revoked these terminals there.
   */
  revokeAllTerminals(): number {
    const changed = this.db
      .prepare(
        `UPDATE device SET status = 'revoked', revoked_at = datetime('now'),
           credential_hash = NULL, updated_at = datetime('now')
         WHERE status IS NULL OR status != 'revoked'`
      )
      .run().changes;
    if (changed > 0) {
      this.logger.warn({ revoked: changed }, 'Gateway unlinked: revoked every local terminal');
    }
    return changed;
  }

  async updateDevice(deviceId: string, name: string): Promise<PairedDevice | null> {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE device SET name = ?, updated_at = ?
         WHERE id = ? AND (status IS NULL OR status != 'revoked')`
      )
      .run(name, now, deviceId);

    if ((result.changes ?? 0) === 0) {
      return null;
    }

    const row = this.db.prepare(`SELECT * FROM device WHERE id = ?`).get(deviceId) as
      DeviceRow | undefined;

    if (!row) return null;

    return toPairedDevice(row);
  }

  getSiteId(): string {
    return this.siteId;
  }

  /** Nothing to stop since the code-expiry timer went with the codes; kept for its callers. */
  stop(): void {}

  /**
   * A gateway upgraded from a build that made 6-digit codes may still hold some in local_config.
   * Nothing redeems them any more; they are removed so no stale secret lingers on disk.
   */
  private dropRetiredCodes(): void {
    try {
      const removed = this.db
        .prepare(`DELETE FROM local_config WHERE key LIKE 'pairing_code_%'`)
        .run().changes;
      if (removed > 0) this.logger.info({ removed }, 'Removed retired pairing codes');
    } catch (err) {
      this.logger.warn({ err }, 'Failed to remove retired pairing codes');
    }
  }
}
