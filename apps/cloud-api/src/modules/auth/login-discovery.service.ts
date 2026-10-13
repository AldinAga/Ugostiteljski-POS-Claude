import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

export interface LoginCandidate {
  tenantId: string;
  tenantName: string;
  passwordHash: string;
}

export interface DiscoveredTenant {
  tenantId: string;
  tenantName: string;
}

/**
 * Upper bound on how many tenants one email is checked against. Each verify is
 * a full argon2id run (~50 ms, 19 MiB), so without a cap an address present in
 * many tenants would turn one throttled request into seconds of CPU.
 */
export const MAX_DISCOVERY_CANDIDATES = 10;

/**
 * Pure core, exported for the spec. Every request performs exactly
 * MAX_DISCOVERY_CANDIDATES verifies: one per candidate (no early exit), the
 * rest against a dummy hash. Padding to the cap was chosen over a wall-clock
 * floor because it equalises the thing that actually varies (argon2 work on a
 * shared libuv pool) instead of guessing a hash cost that differs per host, so
 * response time reveals neither whether nor in how many tenants the email
 * exists. Ten verifies per request is affordable behind the 5/60s throttle.
 */
export async function selectVerifiedTenants(
  candidates: LoginCandidate[],
  password: string,
  verify: (plain: string, stored: string) => Promise<boolean>,
  dummyHash: () => Promise<string>
): Promise<DiscoveredTenant[]> {
  const real = candidates.slice(0, MAX_DISCOVERY_CANDIDATES);
  const padding = MAX_DISCOVERY_CANDIDATES - real.length;
  const dummy = padding > 0 ? await dummyHash() : '';
  const [results] = await Promise.all([
    Promise.all(real.map((c) => verify(password, c.passwordHash))),
    Promise.all(Array.from({ length: padding }, () => verify(password, dummy))),
  ]);
  return real
    .filter((_, i) => results[i])
    .map((c) => ({ tenantId: c.tenantId, tenantName: c.tenantName }))
    .sort((a, b) => a.tenantName.localeCompare(b.tenantName, 'sr'));
}

/**
 * Resolves which tenants an email+password pair can sign in to. This is the
 * one deliberately cross-tenant read in the auth module: it runs before any
 * tenant is known, and it only ever returns a tenant to a caller who has just
 * proved the password for that tenant's employee row.
 */
@Injectable()
export class LoginDiscoveryService implements OnModuleInit {
  private dummy: Promise<string> | null = null;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly passwordHasher: PasswordHasherService
  ) {}

  /**
   * Pre-warm the dummy hash at boot so the first discover request of the
   * process does not pay an extra hash() and stand out by its timing.
   */
  async onModuleInit(): Promise<void> {
    await this.dummyHash();
  }

  async discover(email: string, password: string): Promise<DiscoveredTenant[]> {
    // Case-insensitive match after trim, same as EmployeeService.findByEmail, so a tenant
    // discovered here is one /auth/login will then accept with the same email.
    const candidates = await this.findCandidates(email.trim());
    return selectVerifiedTenants(
      candidates,
      password,
      (plain, stored) => this.passwordHasher.verify(plain, stored),
      () => this.dummyHash()
    );
  }

  private async findCandidates(email: string): Promise<LoginCandidate[]> {
    const rows = await this.db
      .select({
        tenantId: schema.employees.tenantId,
        tenantName: schema.tenants.name,
        passwordHash: schema.employees.passwordHash,
      })
      .from(schema.employees)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.employees.tenantId))
      .where(
        and(
          sql`lower(${schema.employees.email}) = lower(${email})`,
          eq(schema.employees.isActive, true),
          isNotNull(schema.employees.passwordHash),
          eq(schema.tenants.status, 'active')
        )
      )
      // Deterministic order before the limit: when an email exists in more
      // than MAX_DISCOVERY_CANDIDATES tenants, which ones get verified must
      // not be arbitrary (Postgres gives no order guarantee otherwise).
      .orderBy(asc(schema.tenants.createdAt), asc(schema.tenants.id))
      .limit(MAX_DISCOVERY_CANDIDATES);
    return rows.map((r) => ({
      tenantId: r.tenantId,
      tenantName: r.tenantName,
      passwordHash: r.passwordHash as string,
    }));
  }

  /** Hashed once per process: a constant-cost target for unknown emails. */
  private dummyHash(): Promise<string> {
    if (!this.dummy) this.dummy = this.passwordHasher.hash('owner-mobile-discovery-dummy');
    return this.dummy;
  }
}
