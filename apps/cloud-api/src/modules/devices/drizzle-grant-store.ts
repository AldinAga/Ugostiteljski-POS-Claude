import * as crypto from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  hashCredential,
  mintCredential,
  type AuthorityRef,
  type ClaimFailure,
  type ClaimOptions,
  type ClaimResult,
  type Grant,
  type GrantStore,
} from '@platform/onboarding/pairing/node';
import * as schema from '../../database/schema';
// The helper locate.service writes gateway_announcements.secret_hash with.
import { sha256Hex } from '../onboarding/locate.service';

/** Grants in this table are all POS grants; the package's `productKey` has no column here. */
export const POS_PRODUCT_KEY = 'pos';

/** What the redeeming device says about itself; it becomes the device row the claim mints. */
export interface PosClaimDevice {
  name: string;
  platform?: string | null;
  appVersion?: string | null;
  stationId?: string | null;
}

/**
 * POS's own claim predicates (package SPEC section 7, `Extra`). Every member is optional because
 * the conformance suite never passes them; what their absence means is spelled out per member.
 */
export interface PosClaimExtra {
  /**
   * The announcement the redeeming gateway presents. Both or neither: with them, a code the wizard
   * bound to an announcement is claimable only by that announcement's holder; without them, a code
   * bound to any announcement is refused (codes never located this way behave as before).
   */
  announceId?: string;
  announceSecret?: string;
  /** Absent only in the conformance suite: the device is then named after the grant. */
  device?: PosClaimDevice;
}

/** The claim as DeviceService needs it: the minted device and its one-time credential on success,
 *  and on failure the grant row as last read, so the caller can choose POS's own wording. */
export type PosClaimOutcome =
  | { ok: true; grant: Grant; device: schema.Device; credential: string }
  | { ok: false; reason: ClaimFailure; row: schema.DevicePairingCode | null };

type PairingRow = schema.DevicePairingCode;

/** Package field names over POS column names (SPEC section 10); no column is renamed. */
export function toGrant(row: PairingRow): Grant {
  return {
    id: row.id,
    tenantId: row.tenantId,
    locationId: row.locationId ?? null,
    productKey: POS_PRODUCT_KEY,
    deviceType: row.deviceType,
    authority: row.authorityDeviceId
      ? { kind: 'local', deviceId: row.authorityDeviceId }
      : { kind: 'cloud' },
    stationId: row.kitchenStationId ?? null,
    displayName: row.displayName ?? null,
    expiresAt: new Date(row.expiresAt),
    claimedAt: row.redeemedAt ? new Date(row.redeemedAt) : null,
    claimedDeviceId: row.redeemedDeviceId ?? null,
  };
}

function authorityMatches(row: PairingRow, by: AuthorityRef): boolean {
  return by.kind === 'cloud' ? !row.authorityDeviceId : row.authorityDeviceId === by.deviceId;
}

/** Carries a failure out of the transaction callback, so throwing it rolls the device insert back. */
class ClaimRefused extends Error {
  constructor(readonly outcome: Extract<PosClaimOutcome, { ok: false }>) {
    super(outcome.reason);
  }
}

/**
 * `device_pairing_codes` as a `GrantStore` (@platform/onboarding SPEC sections 7 and 10).
 *
 * The decision is ONE conditional UPDATE: unredeemed, unexpired at `now`, authority, tenant (when
 * expected) and POS's announcement binding are all in its WHERE, and the returned row is checked,
 * so no interleaving can claim a code twice or around a predicate. The device the code mints is
 * inserted first in the same transaction, because redeemed_device_id references it; a claim that
 * loses throws, and the rollback takes that device with it. The read before the UPDATE decides
 * nothing that can change under it: it supplies the device's tenant, location and type, and it
 * answers `used` and `expired` early, which are both final once true.
 */
export class DrizzleGrantStore implements GrantStore<PosClaimExtra> {
  constructor(private readonly db: any) {}

  async claim(
    codeHash: string,
    by: AuthorityRef,
    now: Date,
    opts?: ClaimOptions<PosClaimExtra>
  ): Promise<ClaimResult> {
    const outcome = await this.claimForDevice(codeHash, by, now, opts);
    return outcome.ok ? { ok: true, grant: outcome.grant } : { ok: false, reason: outcome.reason };
  }

  async claimForDevice(
    codeHash: string,
    by: AuthorityRef,
    now: Date,
    opts: ClaimOptions<PosClaimExtra> = {},
    // Runs inside the claim's transaction after a successful claim, so whatever it writes (the
    // redeem audit entry) commits or rolls back with the device the claim minted.
    afterClaim?: (tx: any, outcome: Extract<PosClaimOutcome, { ok: true }>) => Promise<void>
  ): Promise<PosClaimOutcome> {
    try {
      return await this.db.transaction(async (tx: any) => {
        const outcome = await this.claimIn(tx, codeHash, by, now, opts);
        if (outcome.ok && afterClaim) await afterClaim(tx, outcome);
        return outcome;
      });
    } catch (err) {
      if (err instanceof ClaimRefused) return err.outcome;
      throw err;
    }
  }

  private async claimIn(
    tx: any,
    codeHash: string,
    by: AuthorityRef,
    now: Date,
    opts: ClaimOptions<PosClaimExtra>
  ): Promise<PosClaimOutcome> {
    const t = schema.devicePairingCodes;
    const refuse = (reason: ClaimFailure, row: PairingRow | null): never => {
      throw new ClaimRefused({ ok: false, reason, row });
    };

    const [pairingCode]: PairingRow[] = await tx
      .select()
      .from(t)
      .where(eq(t.codeHash, codeHash))
      .limit(1);
    if (!pairingCode) return refuse('not_found', null);
    if (pairingCode.redeemedAt) return refuse('used', pairingCode);
    if (new Date(pairingCode.expiresAt).getTime() <= now.getTime()) {
      return refuse('expired', pairingCode);
    }

    // Minted for every claim, because devices_credential_or_parent_chk refuses a device row with
    // neither a credential nor a parent. Only claimForDevice hands it out. A bare claim() drops it,
    // and in POS only the conformance suite calls claim(), including with a local authority:
    // POS's own redeem always claims as the cloud (gateway-issued grants are no longer redeemed),
    // so a device minted under a local authority with an unreachable credential is test-only.
    const credential = mintCredential();
    const device = opts.device;
    const [created]: schema.Device[] = await tx
      .insert(schema.devices)
      .values({
        id: crypto.randomUUID(),
        tenantId: pairingCode.tenantId,
        locationId: pairingCode.locationId,
        deviceType: pairingCode.deviceType,
        name: device?.name ?? pairingCode.displayName ?? pairingCode.deviceType,
        platform: device?.platform ?? null,
        appVersion: device?.appVersion ?? null,
        stationId: device?.stationId ?? null,
        credentialHash: hashCredential(credential),
        status: 'active',
        registeredAt: now,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const claimed: unknown[] = await tx
      .update(t)
      .set({ redeemedAt: now, redeemedDeviceId: created.id })
      .where(
        and(
          eq(t.id, pairingCode.id),
          isNull(t.redeemedAt),
          // Re-checked here although the read above already refused an expired code: the row can
          // change between that read and this UPDATE, and only the UPDATE decides. The instant is
          // the caller's `now`, never SQL now().
          gt(t.expiresAt, now),
          by.kind === 'cloud'
            ? // A grant a gateway issued (once, for its till or kitchen screen) must never be spent
              // as a cloud claim: this mints a CREDENTIALED device, which such a grant never
              // authorised. Such grants are no longer issued, but older rows may live out their TTL.
              isNull(t.authorityDeviceId)
            : eq(t.authorityDeviceId, by.deviceId),
          // Re-link guard: an installation that already belongs to a restaurant must not take a
          // code issued for another one.
          opts.expectedTenantId ? eq(t.tenantId, opts.expectedTenantId) : undefined,
          // Announcement binding: a code locate offered to a browser needs a recorded pick, so
          // located_at without located_announce_id is refused, even for a valid secret.
          or(isNull(t.locatedAt), isNotNull(t.locatedAnnounceId)),
          // A code the wizard bound to an announcement is redeemed only by the gateway presenting
          // THAT announcement's id and secret. In the UPDATE, so a gateway that merely heard the
          // code cannot slip in between a check and the claim.
          opts.announceId && opts.announceSecret
            ? or(
                isNull(t.locatedAnnounceId),
                and(
                  eq(t.locatedAnnounceId, opts.announceId),
                  sql`exists (select 1 from ${schema.gatewayAnnouncements}
                        where ${schema.gatewayAnnouncements.announceId} = ${opts.announceId}
                          and ${schema.gatewayAnnouncements.secretHash} = ${sha256Hex(opts.announceSecret)})`
                )
              )
            : isNull(t.locatedAnnounceId)
        )
      )
      .returning({ id: t.id });

    if (!claimed.length) {
      // Nothing was claimed. A second, read-only look names the reason in the package's
      // precedence; it decides nothing, and the throw rolls the device insert back.
      const [fresh]: PairingRow[] = await tx
        .select()
        .from(t)
        .where(eq(t.id, pairingCode.id))
        .limit(1);
      const row = fresh ?? pairingCode;
      if (row.redeemedAt) return refuse('used', row);
      // Expired between the read above and the UPDATE: say so, not "used".
      if (new Date(row.expiresAt).getTime() <= now.getTime()) return refuse('expired', row);
      if (!authorityMatches(pairingCode, by)) return refuse('wrong_authority', pairingCode);
      if (opts.expectedTenantId && pairingCode.tenantId !== opts.expectedTenantId) {
        return refuse('tenant_mismatch', pairingCode);
      }
      if (row.locatedAnnounceId || row.locatedAt) return refuse('refused', row);
      // Nothing the row shows explains the miss: a concurrent claim won and the row is not yet
      // visible as redeemed to this read.
      return refuse('used', row);
    }

    if (pairingCode.locatedAnnounceId) {
      // The announcement has done its job; its secret must not stay usable.
      await tx
        .delete(schema.gatewayAnnouncements)
        .where(eq(schema.gatewayAnnouncements.announceId, pairingCode.locatedAnnounceId));
    }

    return {
      ok: true,
      grant: toGrant({ ...pairingCode, redeemedAt: now, redeemedDeviceId: created.id }),
      device: created,
      credential,
    };
  }
}
