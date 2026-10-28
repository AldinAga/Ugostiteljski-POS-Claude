import { randomBytes, randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import { generateDeviceCredential, sha256Hex, timingSafeEqualHex } from '../core/device-auth.js';
import type { TerminalClaim, TerminalClaimClient } from './cloud-terminal-claim.js';

export interface DevicePairingCode {
  code: string;
  expiresAt: string;
  deviceType: 'pos' | 'kds' | 'mobile';
  name?: string;
}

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

export interface DevicePairingResult {
  success: boolean;
  device?: PairedDevice;
  /**
   * The plaintext device credential, returned EXACTLY ONCE, only on a successful redemption.
   * Only its SHA-256 digest is persisted; it is never logged and cannot be re-read afterwards.
   * The terminal must store it and send it as `X-Device-Credential` on every later request.
   */
  credential?: string;
  /** The type the code was made for; what a screen compares against its own kind. */
  deviceType?: 'pos' | 'kds' | 'mobile';
  error?: string;
  /** Set only when the code is good but made for another kind of device. */
  errorCode?: 'DEVICE_TYPE_MISMATCH';
  /** Serbian, shown to the person at the screen. */
  errorMessage?: string;
}

/**
 * Said when a 6-digit code meets the wrong kind of screen. The code was made on a paired till
 * while the internet may be down, so unlike the cloud-code wording it does not send anyone to
 * Upravljanje lokalom.
 */
function deviceTypeMismatchMessage(codeType: DevicePairingCode['deviceType']): string {
  if (codeType === 'kds') return 'Ovaj kod je za kuhinjski ekran. Napravite kod za kasu.';
  if (codeType === 'pos') return 'Ovaj kod je za kasu. Napravite kod za kuhinjski ekran.';
  return 'Ovaj kod nije za ovu vrstu uređaja.';
}

/** Most 6-digit codes that may be live at once on one gateway. */
export const MAX_LIVE_CODES = 5;

/** Thrown by generatePairingCode when MAX_LIVE_CODES codes are already live. */
export class PairingCodeLimitError extends Error {
  constructor() {
    super('Too many live pairing codes');
    this.name = 'PairingCodeLimitError';
  }
}

/** One answer for an unknown, used, expired or malformed code: nothing tells them apart. */
export const INVALID_CODE_OUTCOME = {
  ok: false,
  status: 400,
  code: 'INVALID_CODE',
  message: 'Kod nije ispravan ili je istekao. U Upravljanju lokalom napravite novi.',
} as const;

const LOCAL_STORE_FAILED_OUTCOME = {
  ok: false,
  status: 500,
  code: 'LOCAL_STORE_FAILED',
  message:
    'Kod je potrošen, ali uređaj nije sačuvan na gateway-u. Zamolite menadžera da ukloni uređaj u Upravljanju lokalom i napravi novi kod.',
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
      /** The refusal says the CODE was wrong: it counts toward the guessing limiter. */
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
 * Device Pairing Service
 *
 * 1. Gateway generates a short-lived pairing code
 * 2. Device enters the code
 * 3. Gateway verifies and registers the device
 * 4. Device receives a device ID for future authentication
 */
export class DevicePairingService {
  private db: Database.Database;
  private config: Config;
  private logger: Logger;
  private siteId: string;
  private pendingCodes: Map<string, DevicePairingCode> = new Map();
  private readonly CODE_TTL_MS = 5 * 60 * 1000;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    config: Config,
    db: Database.Database,
    logger: Logger,
    /** Null/absent when the gateway has no cloud identity: redeem then refuses honestly. */
    private readonly cloudClaim?: TerminalClaimClient | null
  ) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.siteId = config.SITE_ID ?? config.DEVICE_ID ?? 'site-' + randomBytes(4).toString('hex');

    this.loadPersistedCodes();
    this.startCleanupInterval();
  }

  /** Codes made here that are neither expired nor used. */
  liveCodeCount(): number {
    const now = Date.now();
    let live = 0;
    for (const pairingCode of this.pendingCodes.values()) {
      if (new Date(pairingCode.expiresAt).getTime() > now) live += 1;
    }
    return live;
  }

  async generatePairingCode(
    deviceType: 'pos' | 'kds' | 'mobile',
    name?: string
  ): Promise<DevicePairingCode> {
    // Checked and stored in the same synchronous step (no await between), so two requests at once
    // cannot both pass the check. Each live code is a permanent cloud-linked device waiting to
    // happen, and a 6-digit code is guessable inside its TTL, so the number is kept small.
    if (this.liveCodeCount() >= MAX_LIVE_CODES) throw new PairingCodeLimitError();

    const code = this.generateNumericCode();
    const expiresAt = new Date(Date.now() + this.CODE_TTL_MS).toISOString();

    const pairingCode: DevicePairingCode = {
      code,
      expiresAt,
      deviceType,
      name,
    };

    this.pendingCodes.set(code, pairingCode);
    this.persistCode(code, pairingCode);

    // Never the code: anyone who reads the log could pair a device with it inside its TTL.
    this.logger.info({ deviceType, expiresAt }, 'Generated pairing code');
    return pairingCode;
  }

  /**
   * `expectedType` is the kind of screen that typed the code. When it is given and differs from
   * the type the code was made for, nothing is stored and the code is NOT spent: the right screen
   * can still use it, and the wrong one leaves no credentialed row behind.
   */
  async verifyPairingCode(
    code: string,
    deviceName?: string,
    expectedType?: 'pos' | 'kds'
  ): Promise<DevicePairingResult> {
    let pairingCode = this.pendingCodes.get(code);

    if (!pairingCode) {
      const persisted = this.getPersistedCode(code);
      if (persisted) {
        this.pendingCodes.set(code, persisted);
        pairingCode = persisted;
      } else {
        return { success: false, error: 'Invalid or expired pairing code' };
      }
    }

    if (new Date(pairingCode.expiresAt).getTime() < Date.now()) {
      this.pendingCodes.delete(code);
      this.deletePersistedCode(code);
      return { success: false, error: 'Pairing code expired' };
    }

    if (expectedType && pairingCode.deviceType !== expectedType) {
      return {
        success: false,
        error: 'Pairing code is for another device type',
        errorCode: 'DEVICE_TYPE_MISMATCH',
        errorMessage: deviceTypeMismatchMessage(pairingCode.deviceType),
      };
    }

    const deviceId = randomUUID();
    const name =
      deviceName?.trim() ||
      pairingCode.name?.trim() ||
      (pairingCode.deviceType === 'kds'
        ? 'Kuhinjski ekran'
        : pairingCode.deviceType === 'pos'
          ? 'Kasa'
          : `${pairingCode.deviceType}-${deviceId.slice(0, 6)}`);

    const { device: pairedDevice, credential } = this.mintLocalTerminal({
      deviceId,
      deviceType: pairingCode.deviceType,
      name,
    });

    this.pendingCodes.delete(code);
    this.deletePersistedCode(code);
    return { success: true, device: pairedDevice, credential, deviceType: pairingCode.deviceType };
  }

  /**
   * Stores a terminal this gateway pairs on its own, with no cloud call: a 6-digit code, or a
   * waiting device a manager approved on a till while the internet was down. Origin 'local' is
   * what makes it offline-paired: the heartbeat reports it as such and the cloud registers it
   * under this very id (components/terminal-report.ts). Synchronous, so a caller can run it
   * inside the transaction that claims what it is minted for.
   *
   * `deviceId` must be a UUID: the cloud only accepts UUIDs for an offline-paired terminal (the
   * heartbeat report counts anything else as legacy and never links it).
   */
  mintLocalTerminal(input: {
    deviceId: string;
    deviceType: 'pos' | 'kds' | 'mobile';
    name: string;
  }): { device: PairedDevice; credential: string } {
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
            device_type, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'local', ?, ?)`
      )
      .run(
        deviceId,
        this.siteId,
        input.name,
        sha256Hex(credential),
        tenantId,
        locationId,
        input.deviceType,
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
   * Redeems a code a till or kitchen screen typed on this gateway, by claiming it at the cloud.
   *
   * The cloud's claim is the single-use gate: one UPDATE spends the code and registers the
   * terminal, so a second attempt (or two at once) gets INVALID_CODE and no second terminal. The
   * gateway therefore does not look the code up, hash it or remember it; it only normalises its
   * shape in the route and stores what the cloud returns.
   *
   * The credential is minted here, after a successful claim, and only returned once the row that
   * holds its digest is stored: a credential nobody can verify must never leave this method.
   * If the local insert fails the code is already spent, so the cloud terminal id is logged for
   * support to revoke and the caller gets an honest 500 instead of a credential.
   */
  async redeemFromCloud(input: { code: string; name?: string }): Promise<CloudRedeemOutcome> {
    if (!this.cloudClaim) {
      return {
        ok: false,
        status: 503,
        code: 'GATEWAY_NOT_LINKED',
        message:
          'Gateway nije povezan sa oblakom, pa ne može da primi kod. Povežite ga na stranici gateway-a.',
      };
    }

    const outcome = await this.cloudClaim.claim(input);
    switch (outcome.kind) {
      case 'unreachable':
        return {
          ok: false,
          status: 503,
          code: 'CLOUD_UNREACHABLE',
          message:
            'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.',
        };
      case 'gateway_rejected':
        // Not a verdict on the code, and not told to the device as one: the gateway's own cloud
        // identity is broken, which an operator has to fix.
        this.logger.error('The cloud rejected this gateway while claiming a terminal code');
        return {
          ok: false,
          status: 503,
          code: 'GATEWAY_REJECTED',
          message:
            'Oblak ne prihvata ovaj gateway. Zamolite menadžera da ga ponovo poveže sa oblakom.',
        };
      case 'rate_limited':
        return {
          ok: false,
          status: 429,
          code: 'CLOUD_RATE_LIMITED',
          message: 'Previše pokušaja. Sačekajte minut i pokušajte ponovo.',
          retryAfterSeconds: 60,
        };
      case 'refused':
        return outcome.code === 'CODE_OTHER_LOCATION'
          ? {
              ok: false,
              status: 400,
              code: 'CODE_OTHER_LOCATION',
              message:
                'Ovaj kod je napravljen za drugi lokal. U Upravljanju lokalom ovog lokala napravite novi kod.',
              countsAsFailure: true,
            }
          : { ...INVALID_CODE_OUTCOME, countsAsFailure: true };
      case 'claimed_unreadable':
        // The cloud spent the code and registered a terminal, but we cannot read which. Say so
        // loudly: a manager has to find and remove that orphan in Upravljanje lokalom.
        this.logger.error(
          {
            gatewayDeviceId: this.config.DEVICE_ID,
            claimedAt: new Date().toISOString(),
            typedName: input.name ?? null,
          },
          'A terminal code was claimed at the cloud but its answer was unreadable; a cloud terminal now exists that this gateway does not know. Remove the newest unknown terminal of this location'
        );
        return LOCAL_STORE_FAILED_OUTCOME;
      case 'claimed':
        break;
    }

    return this.storeCloudTerminal(outcome.claim, input.name);
  }

  /**
   * Stores a terminal the cloud registered under this gateway (a claimed code or an owner's
   * approval) and mints its credential. Synchronous: the row exists before this returns, so a
   * caller that acknowledges anything to the cloud afterwards only acknowledges what is stored.
   */
  storeCloudTerminal(claim: TerminalClaim, typedName?: string): CloudRedeemOutcome {
    // The gateway is bound to one tenant and location. The cloud derives both from the gateway's
    // own row, so a different one is a cloud fault; storing it would put a foreign terminal on
    // this gateway. The code is already spent, so the cloud id is logged for revocation.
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
          'Oblak je vratio uređaj za drugi lokal. Kod je potrošen; zamolite menadžera da ukloni uređaj u Upravljanju lokalom i napravi novi kod.',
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
          sha256Hex(credential),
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
        'A terminal code was claimed at the cloud but the terminal could not be stored on the gateway; revoke this cloud device'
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
   * A terminal paired through the cloud code proves who it is with its locator token after the
   * gateway's address changed (the browser's storage is per origin, so the new address holds no
   * credential). The row is found by the token's digest, the digests are compared in constant
   * time, and the credential is ROTATED: the old one, wherever it still sits, stops working.
   *
   * Unknown, revoked and malformed all answer the same refusal as an invalid code, so the route
   * tells a guesser nothing. The token is never logged. Offline-paired (6-digit) terminals never
   * received a token, so they have no locator_hash and cannot adopt: they ask for a code.
   */
  adoptByLocator(locatorToken: unknown, expectedType: unknown): CloudRedeemOutcome {
    const refused = { ...INVALID_CODE_OUTCOME, countsAsFailure: true } as const;
    // The screen says which kind it is, like verifyPairingCode's expectedType: a till must never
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
      .run(sha256Hex(credential), now, row.id, digest, row.credential_hash).changes;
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

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private generateNumericCode(): string {
    const bytes = randomBytes(3);
    const num = bytes.readUIntBE(0, 3) % 1_000_000;
    return num.toString().padStart(6, '0');
  }

  private persistCode(code: string, pairingCode: DevicePairingCode): void {
    const key = `pairing_code_${code}`;
    const value = JSON.stringify(pairingCode);
    this.db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(key, value);
  }

  private getPersistedCode(code: string): DevicePairingCode | null {
    const key = `pairing_code_${code}`;
    const row = this.db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(key) as
      { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as DevicePairingCode;
    } catch {
      return null;
    }
  }

  private deletePersistedCode(code: string): void {
    const key = `pairing_code_${code}`;
    this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(key);
  }

  private loadPersistedCodes(): void {
    try {
      const allConfigs = this.db
        .prepare(`SELECT key, value FROM local_config WHERE key LIKE 'pairing_code_%'`)
        .all() as Array<{ key: string; value: string }>;

      const now = Date.now();
      for (const config of allConfigs) {
        try {
          const pairingCode = JSON.parse(config.value) as DevicePairingCode;
          if (new Date(pairingCode.expiresAt).getTime() > now) {
            this.pendingCodes.set(pairingCode.code, pairingCode);
          } else {
            this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(config.key);
          }
        } catch {
          this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(config.key);
        }
      }

      this.logger.info({ count: this.pendingCodes.size }, 'Loaded persisted pairing codes');
    } catch (err) {
      this.logger.warn({ err }, 'Failed to load persisted pairing codes');
    }
  }

  private startCleanupInterval(): void {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, pairingCode] of this.pendingCodes.entries()) {
        if (new Date(pairingCode.expiresAt).getTime() < now) {
          this.pendingCodes.delete(code);
          try {
            this.deletePersistedCode(code);
          } catch (err) {
            this.logger.error({ err }, 'Failed to delete an expired pairing code');
          }
        }
      }
    }, 60_000);
    // Do not keep process alive solely for cleanup
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }
}
