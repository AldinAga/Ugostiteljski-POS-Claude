import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'node:crypto';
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
 * Lifecycle of demo tenants (feature #9), driven by the seed script
 * (src/scripts/demo-tenant.ts, `npm run db:seed:demo`) and by the internal-token routes of
 * DemoTenantController (internal/demo-tenants, used by the Centralni admin). The safety property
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

  /**
   * The HTTP entry (internal/demo-tenants). Same as create(), plus what a double click or a retry
   * needs: the Idempotency-Key fixes the slug, so a second call finds the tenant the first one
   * made and answers with it (no credentials: they were shown once and are stored nowhere).
   * Every call is bounded by `maxDemos`.
   */
  async createIdempotent(
    input: { name?: string; idempotencyKey: string; maxDemos: number },
    audit: DemoAudit
  ): Promise<
    { replayed: false; credentials: DemoCredentials } | { replayed: true; tenant: DemoTenantView }
  > {
    const slug = demoSlugForKey(input.idempotencyKey);
    try {
      const credentials = await this.create(
        { name: input.name },
        { slug, maxDemos: input.maxDemos, audit }
      );
      return { replayed: false, credentials };
    } catch (error) {
      if (error instanceof DemoAlreadyCreated) {
        const tenant = (await this.list()).find((t) => t.id === error.tenantId);
        if (tenant) return { replayed: true, tenant };
      }
      // Backstop: two calls with one key racing past the lock would meet on the unique slug.
      if (isUniqueViolation(error)) {
        const [existing] = await this.db
          .select({ id: schema.tenants.id })
          .from(schema.tenants)
          .where(and(eq(schema.tenants.slug, slug), eq(schema.tenants.isDemo, true)));
        const tenant = existing && (await this.list()).find((t) => t.id === existing.id);
        if (tenant) return { replayed: true, tenant };
        // The slug belongs to something that is not a demo: refuse cleanly.
        throw new ConflictException('Oznaka restorana je zauzeta. Pokušajte sa drugim ključem.');
      }
      throw error;
    }
  }

  async create(
    input: { name?: string },
    opts: { slug?: string; maxDemos?: number; audit?: DemoAudit } = {}
  ): Promise<DemoCredentials> {
    const slug = opts.slug ?? `demo-${randomBytes(4).toString('hex')}`;
    const name = demoTenantName(input.name, slug);
    const now = new Date();
    const guarded = opts.maxDemos !== undefined || !!opts.slug;
    // Cheap refusals BEFORE the password/PIN hashing (bcrypt is the expensive part, so a
    // duplicate key or a full house must not be able to burn CPU). Not authoritative: the same
    // check runs again under the lock below.
    if (guarded) await assertRoomForDemo(this.db, slug, opts.maxDemos);
    return gate(async () => {
      const scenario = buildDemoScenario(now, randomInt(1, 2 ** 31), TIMEZONE);
      const { plain, secrets } = await generateDemoSecrets(scenario);
      return this.createLocked(opts, slug, name, now, scenario, plain, secrets, guarded);
    });
  }

  private async createLocked(
    opts: { slug?: string; maxDemos?: number; audit?: DemoAudit },
    slug: string,
    name: string,
    now: Date,
    scenario: DemoScenario,
    plain: DemoPlainSecrets,
    secrets: DemoSecrets,
    guarded: boolean
  ): Promise<DemoCredentials> {
    const { tenantId, locationId } = await this.db
      .transaction(async (tx) => {
        if (guarded) {
          // One create at a time: the limit and the key check read what the previous create
          // wrote, so they must not run side by side ("claim, don't check-then-write"). Waiting
          // is bounded: a stuck create must not pile every later request up behind it.
          await (tx as any).execute(sql`set local lock_timeout = '3s'`);
          // Two-int form: a different key space from the single-bigint advisory locks.
          await (tx as any).execute(
            sql`select pg_advisory_xact_lock(${DEMO_LOCK_CLASS}, hashtext('demo-tenant:create'))`
          );
          await assertRoomForDemo(tx as DemoTx, slug, opts.maxDemos);
        }
        return this.insertDemo(tx as DemoTx, opts, slug, name, now, scenario, secrets);
      })
      .catch(rethrowLockTimeout);
    return this.credentials(tenantId, name, locationId, now, plain);
  }

  private async insertDemo(
    tx: DemoTx,
    opts: { audit?: DemoAudit },
    slug: string,
    name: string,
    now: Date,
    scenario: DemoScenario,
    secrets: DemoSecrets
  ): Promise<{ tenantId: string; locationId: string }> {
    {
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
      if (opts.audit) {
        await writeAudit(tx, opts.audit, 'demo_tenant.create', tenant.id, {
          slug,
          name,
          locationId: location.id,
        });
      }
      return { tenantId: tenant.id, locationId: location.id };
    }
  }

  async reset(
    tenantId: string,
    opts: { rngSeed?: number; writer?: typeof writeDemoScenario; audit?: DemoAudit } = {}
  ): Promise<DemoCredentials> {
    const now = new Date();
    const scenario = buildDemoScenario(now, opts.rngSeed ?? randomInt(1, 2 ** 31), TIMEZONE);
    // A reset of a tenant that is not there or is not a demo is refused before the hashing.
    await this.refuseEarly(tenantId, RESET_REFUSAL, 'reset', opts.audit);
    const { plain, secrets } = await gate(() => generateDemoSecrets(scenario));
    const writer = opts.writer ?? writeDemoScenario;

    const { name, locationId } = await this.db
      .transaction(async (tx) => {
        await (tx as any).execute(sql`set local lock_timeout = '3s'`);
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
        if (opts.audit) {
          await writeAudit(tx, opts.audit, 'demo_tenant.reset', tenantId, { name: tenant.name });
        }
        return { name: tenant.name, locationId: location.id };
      })
      .catch(rethrowLockTimeout)
      .catch((e) => this.refusedThenThrow(e, tenantId, 'reset', opts.audit));

    return this.credentials(tenantId, name, locationId, now, plain);
  }

  async remove(tenantId: string, audit?: DemoAudit): Promise<void> {
    await this.refuseEarly(tenantId, DELETE_REFUSAL, 'delete', audit);
    await this.removeInTransaction(tenantId, audit)
      .catch(rethrowLockTimeout)
      .catch((e) => this.refusedThenThrow(e, tenantId, 'delete', audit));
  }

  /**
   * A refused attempt on a tenant that is not a demo (409) or does not exist (404) is evidence:
   * somebody pointed the destructive route at a real tenant. It is written OUTSIDE the
   * transaction that rolls back, with tenant_id NULL (the row must not hang off the tenant it
   * is about) and the id in resource_id. A failed audit write never hides the refusal itself.
   */
  private async refusedThenThrow(
    error: unknown,
    tenantId: string,
    attempted: 'reset' | 'delete',
    audit?: DemoAudit
  ): Promise<never> {
    if (audit && (error instanceof ConflictException || error instanceof NotFoundException)) {
      await this.db
        .insert(schema.auditLogs)
        .values({
          tenantId: null,
          actorType: 'system',
          actorId: audit.actorId,
          action: 'demo_tenant.refused',
          resourceType: 'tenant',
          resourceId: tenantId,
          metadata: {
            attempted,
            status: error.getStatus(),
            ...(audit.operator ? { operator: audit.operator } : {}),
          },
        })
        .catch(() => undefined);
    }
    throw error;
  }

  /** 404 / 409 before any expensive work; the authoritative guard stays the purger's lock. */
  private async refuseEarly(
    tenantId: string,
    refusal: string,
    attempted: 'reset' | 'delete',
    audit?: DemoAudit
  ): Promise<void> {
    const [row] = await this.db
      .select({ isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId));
    if (!row) {
      await this.refusedThenThrow(
        new NotFoundException('Restoran nije pronađen.'),
        tenantId,
        attempted,
        audit
      );
    }
    if (!row.isDemo) {
      await this.refusedThenThrow(new ConflictException(refusal), tenantId, attempted, audit);
    }
  }

  private async removeInTransaction(tenantId: string, audit?: DemoAudit): Promise<void> {
    await this.db.transaction(async (tx) => {
      await (tx as any).execute(sql`set local lock_timeout = '3s'`);
      const tenant = await this.findTenant(tx as DemoTx, tenantId);
      // Written BEFORE the teardown, in its transaction: the row keeps resource_id and the name,
      // and the FK turns tenant_id into NULL when the tenant goes. A refused teardown (a real
      // tenant) rolls the row back with everything else, so only real deletions are recorded.
      if (audit) {
        await writeAudit(tx, audit, 'demo_tenant.delete', tenantId, { name: tenant.name });
      }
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

/** Who asked, for the audit row: the internal-token identity, plus the operator the caller names. */
export interface DemoAudit {
  actorId: string;
  /** Untrusted label from the calling admin (who clicked); stored in metadata, never as the actor. */
  operator?: string;
}

/** Thrown inside create() when the Idempotency-Key already made a tenant; becomes a replay. */
class DemoAlreadyCreated extends Error {
  constructor(readonly tenantId: string) {
    super('demo tenant already created for this key');
  }
}

/**
 * Same key, same slug. 16 hex chars where a random slug has 8, so a keyed slug can never equal
 * one a script made. The key itself is stored nowhere.
 */
export function demoSlugForKey(key: string): string {
  return `demo-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

/** First int of pg_advisory_xact_lock(int, int): this module's own key space (nothing else uses the two-int form). */
const DEMO_LOCK_CLASS = 7101;
const MAX_CONCURRENT_DEMO_OPS = 3;
let activeDemoOps = 0;

/** At most a few demo operations at once per process: each hashes ~10 passwords/PINs (bcrypt). */
async function gate<T>(fn: () => Promise<T>): Promise<T> {
  if (activeDemoOps >= MAX_CONCURRENT_DEMO_OPS) {
    throw new ServiceUnavailableException('Previše istovremenih demo operacija. Pokušajte ponovo.');
  }
  activeDemoOps += 1;
  try {
    return await fn();
  } finally {
    activeDemoOps -= 1;
  }
}

/** lock_timeout (55P03) is a busy answer, not a server error. */
function rethrowLockTimeout(error: unknown): never {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  if (e?.code === '55P03' || e?.cause?.code === '55P03') {
    throw new ServiceUnavailableException('Demo operacija je u toku. Pokušajte ponovo.');
  }
  throw error;
}

/**
 * The slug is free (or already this key's demo) and the demo count is under the limit. A slug
 * held by a REAL tenant is a clean 409, never a unique-violation 500.
 */
async function assertRoomForDemo(
  tx: DemoTx,
  slug: string,
  maxDemos: number | undefined
): Promise<void> {
  const [same] = await tx
    .select({ id: schema.tenants.id, isDemo: schema.tenants.isDemo })
    .from(schema.tenants)
    .where(eq(schema.tenants.slug, slug));
  if (same?.isDemo) throw new DemoAlreadyCreated(same.id);
  if (same)
    throw new ConflictException('Oznaka restorana je zauzeta. Pokušajte sa drugim ključem.');
  if (maxDemos === undefined) return;
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.tenants)
    .where(eq(schema.tenants.isDemo, true));
  if (n >= maxDemos) {
    throw new ConflictException(
      `Dostignut je najveći broj demo restorana (${maxDemos}). Obrišite neki pa pokušajte ponovo.`
    );
  }
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

async function writeAudit(
  tx: DemoTx,
  audit: DemoAudit,
  action: string,
  tenantId: string,
  metadata: Record<string, unknown>
): Promise<void> {
  await tx.insert(schema.auditLogs).values({
    tenantId,
    actorType: 'system',
    actorId: audit.actorId,
    action,
    resourceType: 'tenant',
    resourceId: tenantId,
    metadata: { ...metadata, ...(audit.operator ? { operator: audit.operator } : {}) },
  });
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
