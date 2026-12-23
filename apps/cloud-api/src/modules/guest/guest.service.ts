import { Injectable, Inject, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { GuestQrTokenService } from '../../common/guest-qr-token.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { LicenceStateService } from '../licence/licence-state.service';
import { guestLicenceRefusal, guestLockedOut } from '../licence/licence-refusal';

// One dining visit, not a staff shift -- JWT_ACCESS_TTL_SECONDS (the default every other
// access token uses) is tuned for the latter and would log a table out mid-meal.
const GUEST_SESSION_TTL_SECONDS = 3 * 60 * 60;

const GUEST_ROLE_NAME = 'QR Gost';
const GUEST_EMPLOYEE_CODE = 'QR-GUEST';
// Deliberately excludes orders.read -- see order.controller.ts's comment on GET /orders. A
// guest may create, extend and send ITS OWN order; it must not be able to list every order
// at the location. catalog.view lets guest-web read the menu (GET /catalog/categories and
// /catalog/products); migration 0032 grants it to "QR Gost" roles created before it existed.
const GUEST_PERMISSIONS = ['orders.create', 'orders.add_item', 'orders.send', 'catalog.view'];

export interface GuestSession {
  accessToken: string;
  expiresIn: number;
  tenantId: string;
  locationId: string;
  currency: string;
  tableId: string;
  tableLabel: string;
  // Lets the guest client attribute its own order-create/add-item/send-to-kitchen calls to
  // the "QR Gost" identity explicitly (order.controller.ts's routes trust employeeId from the
  // body, not from the token) -- without it, orders placed via a guest session carry no
  // employeeId at all, which is honest (nothing is faked) but useless for reporting: there'd
  // be no way to tell a self-service order apart from any other unattributed row.
  employeeId: string;
  // Per-tenant branding for the guest menu (logo/accent colour/background photo), set by the
  // restaurant owner through admin-web's Settings page (tenants.branding jsonb). Every field is
  // optional -- an unbranded tenant simply gets guest-web's own default look, never a broken one.
  branding: {
    tenantName: string;
    logoUrl?: string;
    primaryColor?: string;
    backgroundImageUrl?: string;
  };
  // Central-admin demo tenant (feature #9): guest-web shows a DEMO chip. Server-derived.
  isDemo: boolean;
}

@Injectable()
export class GuestService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly guestQrToken: GuestQrTokenService,
    private readonly authTokens: AuthTokenService,
    private readonly licence: LicenceStateService
  ) {}

  async redeemTableToken(token: string): Promise<GuestSession> {
    const tableId = this.guestQrToken.verifyTableToken(token);
    if (!tableId) throw new UnauthorizedException('Nevažeći QR kod.');

    // Manual joins, not the relational query builder's `with` -- this doesn't depend on
    // relations() being declared for tables/areas/locations, only on the FK columns
    // themselves, so it can't silently break if that changes.
    const [row] = await this.db
      .select({
        tableId: schema.tables.id,
        tableNumber: schema.tables.number,
        tableName: schema.tables.name,
        tableActive: schema.tables.isActive,
        areaActive: schema.areas.isActive,
        locationId: schema.locations.id,
        tenantId: schema.locations.tenantId,
        currency: schema.locations.currency,
      })
      .from(schema.tables)
      .innerJoin(schema.areas, eq(schema.tables.areaId, schema.areas.id))
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(eq(schema.tables.id, tableId))
      .limit(1);

    if (!row || !row.tableActive || !row.areaActive) {
      throw new NotFoundException('Sto nije pronađen.');
    }

    // A blocked or missing licence issues no session (a genuine expiry still does: the guest
    // reads the menu). Checked before anything is created for the tenant.
    if (guestLockedOut(await this.licence.getForTenant(row.tenantId))) {
      throw guestLicenceRefusal();
    }

    const guestEmployeeId = await this.getOrCreateGuestEmployee(row.tenantId);
    const { token: accessToken, expiresIn } = this.authTokens.issueAccessToken(
      guestEmployeeId,
      row.tenantId,
      GUEST_SESSION_TTL_SECONDS,
      { guestTableId: row.tableId }
    );

    const [tenant] = await this.db
      .select({
        name: schema.tenants.name,
        branding: schema.tenants.branding,
        isDemo: schema.tenants.isDemo,
      })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, row.tenantId))
      .limit(1);
    const brandingRaw = (tenant?.branding ?? {}) as Record<string, unknown>;

    return {
      accessToken,
      expiresIn,
      tenantId: row.tenantId,
      locationId: row.locationId,
      currency: row.currency,
      tableId: row.tableId,
      tableLabel: row.tableName?.trim() || `Sto ${row.tableNumber}`,
      employeeId: guestEmployeeId,
      branding: {
        tenantName: tenant?.name ?? '',
        logoUrl: typeof brandingRaw.logoUrl === 'string' ? brandingRaw.logoUrl : undefined,
        primaryColor:
          typeof brandingRaw.primaryColor === 'string' ? brandingRaw.primaryColor : undefined,
        backgroundImageUrl:
          typeof brandingRaw.backgroundImageUrl === 'string'
            ? brandingRaw.backgroundImageUrl
            : undefined,
      },
      isDemo: tenant?.isDemo === true,
    };
  }

  private async getOrCreateGuestEmployee(tenantId: string): Promise<string> {
    const existing = await this.db
      .select({ id: schema.employees.id })
      .from(schema.employees)
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.employees.employeeCode, GUEST_EMPLOYEE_CODE)
        )
      )
      .limit(1);
    if (existing[0]) return existing[0].id;

    const roleId = await this.getOrCreateGuestRole(tenantId);
    const now = new Date();

    // employees carries a real unique index on (tenantId, employeeCode) (unlike roles, see
    // getOrCreateGuestRole below), so onConflictDoNothing + a re-select on the losing side of
    // a race is both correct and complete here -- not just an optimistic best-effort.
    const inserted = await this.db
      .insert(schema.employees)
      .values({
        id: randomUUID(),
        tenantId,
        employeeCode: GUEST_EMPLOYEE_CODE,
        firstName: 'QR',
        lastName: 'Gost',
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: schema.employees.id });

    const employeeId =
      inserted[0]?.id ??
      (
        await this.db
          .select({ id: schema.employees.id })
          .from(schema.employees)
          .where(
            and(
              eq(schema.employees.tenantId, tenantId),
              eq(schema.employees.employeeCode, GUEST_EMPLOYEE_CODE)
            )
          )
          .limit(1)
      )[0]?.id;
    if (!employeeId) throw new Error('Failed to create QR guest employee');

    await this.db
      .insert(schema.employeeRoles)
      .values({ employeeId, roleId, assignedAt: now })
      .onConflictDoNothing();

    return employeeId;
  }

  // roles carries only a plain (non-unique) index on (tenantId, name) -- select-then-insert is
  // the same pattern seed.ts's own getOrCreate() already uses for roles, for the same reason:
  // there is no unique constraint here for onConflictDoNothing to catch a race on. The residual
  // window (two tenants' very first-ever QR redemption landing in the same instant) can at
  // worst leave one unused duplicate "QR Gost" role row behind -- harmless, since every
  // subsequent call selects the first match and this method is the only thing that ever reads
  // the role by name.
  private async getOrCreateGuestRole(tenantId: string): Promise<string> {
    const existing = await this.db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(and(eq(schema.roles.tenantId, tenantId), eq(schema.roles.name, GUEST_ROLE_NAME)))
      .limit(1);
    if (existing[0]) return existing[0].id;

    const now = new Date();
    const permissions: Record<string, boolean> = {};
    for (const key of GUEST_PERMISSIONS) permissions[key] = true;

    const [role] = await this.db
      .insert(schema.roles)
      .values({
        id: randomUUID(),
        tenantId,
        name: GUEST_ROLE_NAME,
        description: 'Samostalno naručivanje putem QR koda',
        isSystem: false,
        permissions,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: schema.roles.id });

    for (const key of GUEST_PERMISSIONS) {
      await this.db
        .insert(schema.rolePermissions)
        .values({ roleId: role.id, permissionKey: key, grantedAt: now })
        .onConflictDoNothing();
    }

    return role.id;
  }
}
