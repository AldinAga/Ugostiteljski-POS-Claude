import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { normalizeClaimCode } from '../onboarding/claim-code';
import { DeviceService } from './device.service';

const sha256Hex = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

// One message for every miss, so the route cannot be used to tell an unknown code from an
// expired, claimed or foreign-location one.
const CLAIM_MISS = 'Kod nije ispravan ili je istekao.';

@Injectable()
export class GatewayClaimService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly devices: DeviceService,
    private readonly audit: AuditService
  ) {}

  /**
   * Binds the announcement showing the code to the caller's tenant and one of its locations. The
   * tenant comes from the authenticated request, never from the body.
   */
  async claim(tenantId: string, userId: string, code: string, locationId: string) {
    const normalized = normalizeClaimCode(code);
    if (!normalized) throw new NotFoundException(CLAIM_MISS);

    // Location ids come from the client and are not authorization: the location must be this
    // tenant's. Checked before the claim so a wrong location does not burn a live code.
    const [location] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!location) throw new NotFoundException(CLAIM_MISS);

    // The UPDATE is the guard (claim, don't check-then-write): two owners racing one code both
    // reach this statement and exactly one gets a row back.
    const claimed: { announceId: string; hostname: string; lanUrls: string[] }[] = await this.db
      .update(schema.gatewayAnnouncements)
      .set({
        claimedTenantId: tenantId,
        claimedLocationId: locationId,
        claimedBy: userId,
        claimedAt: new Date(),
      })
      .where(
        and(
          eq(schema.gatewayAnnouncements.claimCodeHash, sha256Hex(normalized)),
          gt(schema.gatewayAnnouncements.claimExpiresAt, sql`now()`),
          isNull(schema.gatewayAnnouncements.claimedAt),
          // A row without a secret (pre-0042) could never fetch its pairing code afterwards.
          isNotNull(schema.gatewayAnnouncements.secretHash)
        )
      )
      .returning({
        announceId: schema.gatewayAnnouncements.announceId,
        hostname: schema.gatewayAnnouncements.hostname,
        lanUrls: schema.gatewayAnnouncements.lanUrls,
      });
    if (!claimed.length) throw new NotFoundException(CLAIM_MISS);
    const [row] = claimed;

    // The global audit interceptor does not read request.employeeId, so it would record this
    // POST without naming the user. Neither the code nor the secret is written.
    await this.audit.log({
      tenantId,
      actorType: 'employee',
      actorId: userId,
      action: 'gateway.claim',
      resourceType: 'gateway_announcement',
      resourceId: row.announceId,
      locationId,
      metadata: { hostname: row.hostname },
    });

    return { hostname: row.hostname, lanUrls: row.lanUrls };
  }

  /**
   * Polled by the unlinked gateway. A wrong secret or an unclaimed announcement both answer
   * { claimed: false }: a miss must look like "not yet", never like a 401 that confirms an id.
   * Once claimed, every call mints a fresh pairing code bound to this announcement, so a code
   * lost in transit never strands the gateway; the first redeem deletes the announcement and
   * every other code of it stops working with it.
   */
  async status(
    announceId: string,
    secret: string
  ): Promise<{ claimed: false } | { claimed: true; code: string }> {
    const [row] = await this.db
      .select({
        claimedTenantId: schema.gatewayAnnouncements.claimedTenantId,
        claimedLocationId: schema.gatewayAnnouncements.claimedLocationId,
        claimerEmployeeId: schema.employees.id,
      })
      .from(schema.gatewayAnnouncements)
      // claimed_by is free text, while the pairing code's created_by_employee_id is a foreign key to
      // employees. Only an employee of the claiming tenant that still exists is carried over; any
      // other value mints the code unnamed rather than failing the insert and stranding the gateway.
      .leftJoin(
        schema.employees,
        and(
          sql`${schema.employees.id}::text = ${schema.gatewayAnnouncements.claimedBy}`,
          eq(schema.employees.tenantId, schema.gatewayAnnouncements.claimedTenantId)
        )
      )
      .where(
        and(
          eq(schema.gatewayAnnouncements.announceId, announceId),
          eq(schema.gatewayAnnouncements.secretHash, sha256Hex(secret)),
          isNotNull(schema.gatewayAnnouncements.claimedAt)
        )
      )
      .limit(1);
    if (!row?.claimedTenantId || !row.claimedLocationId) return { claimed: false };

    // The code names the employee who claimed it, like a code minted in the wizard does. It is
    // inserted already bound to this announcement: a bind as a second statement could fail and
    // leave a live code that links whichever gateway types it.
    const minted = await this.devices.generatePairingCode(
      {
        tenantId: row.claimedTenantId,
        locationId: row.claimedLocationId,
        deviceType: 'site_gateway',
      },
      row.claimerEmployeeId ?? undefined,
      { locatedAnnounceId: announceId }
    );
    return { claimed: true, code: minted.code };
  }
}
