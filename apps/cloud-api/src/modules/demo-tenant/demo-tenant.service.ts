import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { hashPassword, hashPin } from '../../database/seed-credentials';
import { pinLookup, requirePinLookupKey } from '../../common/auth/pin-lookup';
import { writeDemoLicence } from './demo-licence';
import {
  NOT_A_DEMO_TENANT_MESSAGE,
  purgeDemoBusinessData,
  teardownDemoTenant,
} from './demo-data-purger';
import { writeDemoScenario, type DemoSecrets, type DemoTx } from './demo-scenario.writer';
import { buildDemoScenario, DEMO_SEED_VERSION } from './scenario/build-demo-scenario';
import type { DemoScenario } from './scenario/demo-scenario.types';
import { DEMO_EMPLOYEES, DEMO_ROLES } from './scenario/demo-menu';

const DEFAULT_NAME = 'Demo Restoran & Bar';
const TIMEZONE = 'Europe/Belgrade';
/**
 * Every default-named demo used to be „Demo Restoran & Bar“, so a list of demos
 * showed indistinguishable rows. The default carries the slug's first 4 hex
 * chars (the slug is already unique and shown next to the name); a name the
 * salesperson typed is theirs and kept.
 */
export function demoTenantName(requested: string | undefined, slug: string): string {
  const typed = requested?.trim();
  if (typed) return typed;
  return `${DEFAULT_NAME} #${slug.replace(/^demo-/, '').slice(0, 4)}`;
}

const RESET_REFUSAL = 'Samo demo restoran može da se resetuje.';
const DELETE_REFUSAL = 'Samo demo restoran može da se obriše.';

export interface DemoTenantView {
  id: string;
  name: string;
  slug: string;
  locationId: string | null;
  demoSeededAt: string | null;
  demoSeedVersion: number | null;
  createdAt: string;
}
export interface DemoCredentials {
  tenantId: string;
  name: string;
  locationId: string;
  ownerEmail: string;
  password: string;
  demoSeededAt: string;
  employees: Array<{ code: string; name: string; role: string; pin: string }>;
}

/** Plaintext secrets of one demo tenant: returned once in the response, never stored or logged. */
interface DemoPlainSecrets {
  password: string;
  pins: Record<string, string>;
}

/**
 * Fresh credentials per demo tenant and per reset. The fixed seed password/PINs
 * would make every demo tenant share one login, so anyone who ever saw one demo
 * could open all of them, including after a reset meant to revoke that access.
 */
async function generateDemoSecrets(
  scenario: DemoScenario
): Promise<{ plain: DemoPlainSecrets; secrets: DemoSecrets }> {
  const password = `Demo-${randomBytes(9).toString('base64url')}`;
  const pins: Record<string, string> = {};
  const used = new Set<string>();
  for (const e of scenario.employees) {
    // Unique within the tenant: PIN login identifies the employee by the PIN.
    let pin: string;
    do pin = String(randomInt(0, 10_000)).padStart(4, '0');
    while (used.has(pin));
    used.add(pin);
    pins[e.key] = pin;
  }
  const pinHashes: Record<string, string> = {};
  for (const [key, pin] of Object.entries(pins)) pinHashes[key] = hashPin(pin);
  // Read here, once per create/reset: a missing key refuses the operation instead of writing
  // employees whose PINs the login can never find.
  const pinKey = requirePinLookupKey();
  return {
    plain: { password, pins },
    secrets: {
      pinHashes,
      pinLookupFor: (employeeKey, tenantId) => pinLookup(pinKey, tenantId, pins[employeeKey]),
      passwordHash: await hashPassword(password),
    },
  };
}

/**
 * Lifecycle of demo tenants (feature #9), driven only by the seed script
 * (src/scripts/demo-tenant.ts, `npm run db:seed:demo`) -- there is no HTTP route. The safety property
 * is that reset/remove can never touch a real tenant. That guard is owned by the
 * purger: purgeDemoBusinessData / teardownDemoTenant open with
 * `SELECT … WHERE is_demo FOR UPDATE` inside the transaction that deletes, so a
 * concurrent flip of is_demo or a second reset waits on the row lock instead of
 * racing a separate check ("claim, don't check-then-write"). This service only
 * runs them inside its transaction and translates their refusal into a 409; the
 * plain lookup before it exists to tell "unknown id" (404) from "real tenant" (409).
 */
@Injectable()
export class DemoTenantService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: DemoTx) {}

  async list(): Promise<DemoTenantView[]> {
    // One row per tenant: a demo tenant may gain a second location, and a join
    // would list it twice. The oldest location is the one create() made.
    // Raw aliases on purpose: drizzle renders column refs inside a select-field
    // sql`` unqualified, which turned the correlation into locations.id = locations.tenant_id.
    const firstLocation = sql<string | null>`(
      select l.id from locations l
      where l.tenant_id = "tenants"."id"
      order by l.created_at asc, l.id asc
      limit 1)`;
    const rows = await this.db
      .select({ tenant: schema.tenants, locationId: firstLocation })
      .from(schema.tenants)
      .where(eq(schema.tenants.isDemo, true))
      .orderBy(desc(schema.tenants.createdAt), asc(schema.tenants.id));
    return rows.map(({ tenant, locationId }) => ({
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      locationId: locationId ?? null,
      demoSeededAt: tenant.demoSeededAt?.toISOString() ?? null,
      demoSeedVersion: tenant.demoSeedVersion ?? null,
      createdAt: tenant.createdAt.toISOString(),
    }));
  }

  async create(input: { name?: string }): Promise<DemoCredentials> {
    const slug = `demo-${randomBytes(4).toString('hex')}`;
    const name = demoTenantName(input.name, slug);
    const now = new Date();
    const scenario = buildDemoScenario(now, randomInt(1, 2 ** 31), TIMEZONE);
    const { plain, secrets } = await generateDemoSecrets(scenario);

    const { tenantId, locationId } = await this.db.transaction(async (tx) => {
      const [tenant] = await tx
        .insert(schema.tenants)
        .values({
          name,
          slug,
          status: 'active',
          isDemo: true,
          demoSeededAt: now,
          demoSeedVersion: DEMO_SEED_VERSION,
          branding: {
            primaryColor: '#C0392B',
            secondaryColor: '#2C3E50',
            accentColor: '#E67E22',
            logoUrl: '',
          },
        })
        .returning();
      const [legalEntity] = await tx
        .insert(schema.legalEntities)
        .values({
          tenantId: tenant.id,
          name: `${name} d.o.o.`,
          type: 'llc',
          isDefault: true,
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
        })
        .returning();
      const [location] = await tx
        .insert(schema.locations)
        .values({
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: `${name} — Terazije`,
          code: 'LOC1',
          type: 'restaurant',
          timezone: TIMEZONE,
          currency: 'RSD',
          language: 'sr-Latn',
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
          settings: { receiptFooter: 'Hvala na poseti!', autoSendToKitchen: true },
        })
        .returning();
      await writeDemoScenario(tx as DemoTx, {
        tenantId: tenant.id,
        locationId: location.id,
        scenario,
        secrets,
      });
      // Same transaction as the tenant: a demo can never exist without its licence
      // (LicenceGuard would 402 every login), so there is nothing to compensate.
      await writeDemoLicence(tx, tenant.id, now);
      return { tenantId: tenant.id, locationId: location.id };
    });

    return this.credentials(tenantId, name, locationId, now, plain);
  }

  async reset(
    tenantId: string,
    opts: { rngSeed?: number; writer?: typeof writeDemoScenario } = {}
  ): Promise<DemoCredentials> {
    const now = new Date();
    const scenario = buildDemoScenario(now, opts.rngSeed ?? randomInt(1, 2 ** 31), TIMEZONE);
    const { plain, secrets } = await generateDemoSecrets(scenario);
    const writer = opts.writer ?? writeDemoScenario;

    const { name, locationId } = await this.db.transaction(async (tx) => {
      const tenant = await this.findTenant(tx as DemoTx, tenantId);
      // Takes the FOR UPDATE lock and refuses a non-demo tenant before deleting.
      await refuseUnlessDemo(purgeDemoBusinessData(tx as DemoTx, tenantId), RESET_REFUSAL);
      const [location] = await tx
        .select({ id: schema.locations.id })
        .from(schema.locations)
        .where(eq(schema.locations.tenantId, tenantId))
        .orderBy(asc(schema.locations.createdAt), asc(schema.locations.id))
        .limit(1);
      if (!location) throw new ConflictException('Demo restoran nema lokaciju.');
      await writer(tx as DemoTx, { tenantId, locationId: location.id, scenario, secrets });
      // Conditional on is_demo again: the lock already guarantees it, the predicate
      // makes the statement itself unable to stamp a real tenant.
      const stamped = await tx
        .update(schema.tenants)
        .set({ demoSeededAt: now, demoSeedVersion: DEMO_SEED_VERSION, updatedAt: now })
        .where(and(eq(schema.tenants.id, tenantId), eq(schema.tenants.isDemo, true)))
        .returning({ id: schema.tenants.id });
      if (stamped.length !== 1) throw new ConflictException(RESET_REFUSAL);
      // A reset must always leave a currently valid licence, never a stale one.
      await writeDemoLicence(tx, tenantId, now);
      return { name: tenant.name, locationId: location.id };
    });

    return this.credentials(tenantId, name, locationId, now, plain);
  }

  async remove(tenantId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.findTenant(tx as DemoTx, tenantId);
      await refuseUnlessDemo(teardownDemoTenant(tx as DemoTx, tenantId), DELETE_REFUSAL);
    });
  }

  /** Existence only (404). Not a guard: is_demo is decided under the purger's lock. */
  private async findTenant(tx: DemoTx, tenantId: string) {
    const [tenant] = await tx
      .select({ id: schema.tenants.id, name: schema.tenants.name })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId));
    if (!tenant) throw new NotFoundException('Restoran nije pronađen.');
    return tenant;
  }

  private credentials(
    tenantId: string,
    name: string,
    locationId: string,
    seededAt: Date,
    plain: DemoPlainSecrets
  ): DemoCredentials {
    const owner = DEMO_EMPLOYEES.find((e) => e.roleKey === 'owner')!;
    return {
      tenantId,
      name,
      locationId,
      ownerEmail: owner.email,
      password: plain.password,
      demoSeededAt: seededAt.toISOString(),
      employees: DEMO_EMPLOYEES.map((e) => ({
        code: e.code,
        name: `${e.firstName} ${e.lastName}`,
        role: DEMO_ROLES.find((r) => r.key === e.roleKey)!.name,
        pin: plain.pins[e.key],
      })),
    };
  }
}

/** Maps the purger's plain-Error refusal to a 409 carrying the route's own message. */
async function refuseUnlessDemo(work: Promise<void>, refusal: string): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error && error.message === NOT_A_DEMO_TENANT_MESSAGE) {
      throw new ConflictException(refusal);
    }
    throw error;
  }
}
