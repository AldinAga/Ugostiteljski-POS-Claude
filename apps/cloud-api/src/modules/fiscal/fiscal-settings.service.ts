import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { AuditService } from '../audit/audit.service';

const t = schema.fiscalLocationSettings;

export interface StornoThresholdView {
  locationId: string;
  thresholdMinor: number;
  version: number;
  appliedVersion: number | null;
  // The threshold of appliedVersion, as the till confirmed it; null until one is acknowledged.
  appliedThresholdMinor: number | null;
  appliedAt: Date | null;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export interface FiscalProviderMode {
  locationId: string | null;
  isDemo: boolean;
  fiscalProvider: 'live' | 'mock';
  /** First real fiscal receipt of the location (null = not yet, so training mode may still be used). */
  trainingClosedAt: Date | null;
}

/**
 * The storno approval threshold per location: the cloud admin writes it, the site gateway pulls
 * it and acknowledges the version it stored. Every query is scoped by tenantId; a locationId from
 * a client is checked against the tenant before it is used, and the gateway side never takes one
 * from the request at all (it comes from the authenticated gateway row).
 */
@Injectable()
export class FiscalSettingsService {
  private readonly logger = new Logger(FiscalSettingsService.name);

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly audit: AuditService
  ) {}

  private view(locationId: string, row?: typeof t.$inferSelect): StornoThresholdView {
    return {
      locationId,
      thresholdMinor: row?.stornoApprovalThresholdMinor ?? 0,
      version: row?.version ?? 0,
      appliedVersion: row?.appliedVersion ?? null,
      appliedThresholdMinor: row?.appliedThresholdMinor ?? null,
      appliedAt: row?.appliedAt ?? null,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  /** 404 for a location that is not this tenant's, same answer as for one that does not exist. */
  private async assertLocation(tenantId: string, locationId: string): Promise<void> {
    const [loc] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!loc) throw new NotFoundException('Lokacija nije pronađena.');
  }

  private async findRow(tenantId: string, locationId: string) {
    const [row] = await this.db
      .select()
      .from(t)
      .where(and(eq(t.tenantId, tenantId), eq(t.locationId, locationId)))
      .limit(1);
    return row as typeof t.$inferSelect | undefined;
  }

  async get(tenantId: string, locationId: string): Promise<StornoThresholdView> {
    await this.assertLocation(tenantId, locationId);
    return this.view(locationId, await this.findRow(tenantId, locationId));
  }

  async set(
    tenantId: string,
    locationId: string,
    thresholdMinor: number,
    actorId: string | undefined
  ): Promise<StornoThresholdView> {
    await this.assertLocation(tenantId, locationId);
    // Read only to describe the change in the audit trail; the write below does not depend on it.
    const before = await this.findRow(tenantId, locationId);
    // One statement: concurrent writers each bump the version from the committed row, so two
    // admins can never end up on the same version with different thresholds.
    const [row] = await this.db
      .insert(t)
      .values({
        tenantId,
        locationId,
        stornoApprovalThresholdMinor: thresholdMinor,
        version: 1,
        updatedBy: actorId ?? null,
      })
      .onConflictDoUpdate({
        target: [t.tenantId, t.locationId],
        set: {
          stornoApprovalThresholdMinor: thresholdMinor,
          version: sql`${t.version} + 1`,
          updatedBy: actorId ?? null,
          updatedAt: sql`now()`,
        },
      })
      .returning();

    await this.audit.log({
      tenantId,
      actorType: 'employee',
      actorId,
      action: 'fiscal.storno_threshold.updated',
      resourceType: 'fiscal_location_settings',
      resourceId: locationId,
      locationId,
      metadata: {
        before: { thresholdMinor: before?.stornoApprovalThresholdMinor ?? 0 },
        after: { thresholdMinor: row.stornoApprovalThresholdMinor, version: row.version },
      },
    });
    return this.view(locationId, row);
  }

  /**
   * Which fiscal provider the calling gateway may use. Fail-closed: a demo tenant, a gateway with
   * no location, a missing tenant row or any read error all answer mock, never live. Only a
   * tenant row read successfully with is_demo = false yields live. Tenant comes from the gateway
   * row, never from a request.
   */
  async providerModeForGateway(gateway: {
    id?: string;
    tenantId: string;
    locationId: string | null;
  }): Promise<FiscalProviderMode> {
    const blocked: FiscalProviderMode = {
      locationId: gateway.locationId,
      isDemo: true,
      fiscalProvider: 'mock',
      trainingClosedAt: null,
    };
    if (!gateway.locationId) return blocked;
    try {
      const [tenant] = await this.db
        .select({ isDemo: schema.tenants.isDemo })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, gateway.tenantId))
        .limit(1);
      if (!tenant || tenant.isDemo !== false) return blocked;
      const row = await this.findRow(gateway.tenantId, gateway.locationId);
      return {
        locationId: gateway.locationId,
        isDemo: false,
        fiscalProvider: 'live',
        // Permanent record of the first real fiscal receipt. The gateway may switch training mode on
        // only while this is null AND this answer arrived: a 503 means unknown, never "not closed".
        trainingClosedAt: row?.fiscalTrainingClosedAt ?? null,
      };
    } catch (err) {
      // A transient read error must not silently move a real restaurant onto mock: 503 tells the
      // gateway "unknown", and it keeps its last known mode.
      this.logger.error(
        `provider-mode read failed for gateway ${gateway.id ?? '?'}: ${(err as Error)?.message}`
      );
      throw new ServiceUnavailableException('Fiscal provider mode temporarily unavailable');
    }
  }

  /** What the calling gateway has not stored yet; its location is the gateway row's, not a client's. */
  async pendingForGateway(gateway: { tenantId: string; locationId: string | null }) {
    if (!gateway.locationId) return { pending: null };
    const row = await this.findRow(gateway.tenantId, gateway.locationId);
    if (!row || row.version <= (row.appliedVersion ?? 0)) return { pending: null };
    return {
      pending: {
        locationId: row.locationId,
        thresholdMinor: row.stornoApprovalThresholdMinor,
        version: row.version,
      },
    };
  }

  async acknowledge(
    gateway: { tenantId: string; locationId: string | null },
    version: number
  ): Promise<{ locationId: string; appliedVersion: number; appliedAt: Date }> {
    const miss = () => new NotFoundException('Nema takve verzije podešavanja.');
    if (!gateway.locationId) throw miss();
    // The UPDATE is the guard: only the CURRENT version (the row holds the threshold of that
    // version alone, so only then is the value being confirmed known) and only strictly forward.
    // applied_version can never go backwards, whatever order a retrying or racing gateway
    // delivers its acknowledgements in. The confirmed value is copied from the same row in the
    // same statement, so it can never describe a different version than applied_version.
    const [claimed] = await this.db
      .update(t)
      .set({
        appliedVersion: version,
        appliedThresholdMinor: sql`${t.stornoApprovalThresholdMinor}`,
        appliedAt: sql`now()`,
      })
      .where(
        and(
          eq(t.tenantId, gateway.tenantId),
          eq(t.locationId, gateway.locationId),
          eq(t.version, version),
          sql`coalesce(${t.appliedVersion}, 0) < ${version}`
        )
      )
      .returning();
    if (claimed) {
      return {
        locationId: claimed.locationId,
        appliedVersion: claimed.appliedVersion,
        appliedAt: claimed.appliedAt,
      };
    }
    // Lost the claim: tell a never-issued version (404) from one already acknowledged.
    const row = await this.findRow(gateway.tenantId, gateway.locationId);
    if (!row || row.version < version) throw miss();
    // Replay of the acknowledgement that was already recorded (lost response): same answer.
    if (row.appliedVersion === version) {
      return {
        locationId: row.locationId,
        appliedVersion: row.appliedVersion,
        appliedAt: row.appliedAt as Date,
      };
    }
    // Already superseded by a newer write or already acknowledged past this version: the gateway
    // pulls `pending` again and acknowledges the current one.
    throw new ConflictException('Verzija je zastarela, preuzmite novu.');
  }
}
