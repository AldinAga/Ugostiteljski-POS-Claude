import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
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
 * Pure core, exported for the spec. Every candidate is verified (no early
 * exit) and an empty candidate list still costs one verify against a dummy
 * hash, so response time does not reveal how many tenants know this email.
 */
export async function selectVerifiedTenants(
  candidates: LoginCandidate[],
  password: string,
  verify: (plain: string, stored: string) => Promise<boolean>,
  dummyHash: () => Promise<string>
): Promise<DiscoveredTenant[]> {
  if (candidates.length === 0) {
    await verify(password, await dummyHash());
    return [];
  }
  const results = await Promise.all(candidates.map((c) => verify(password, c.passwordHash)));
  return candidates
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
export class LoginDiscoveryService {
  private dummy: Promise<string> | null = null;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly passwordHasher: PasswordHasherService
  ) {}

  async discover(email: string, password: string): Promise<DiscoveredTenant[]> {
    // Exact match after trim, same as EmployeeService.findByEmail, so a tenant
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
          eq(schema.employees.email, email),
          eq(schema.employees.isActive, true),
          isNotNull(schema.employees.passwordHash),
          eq(schema.tenants.status, 'active')
        )
      )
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
