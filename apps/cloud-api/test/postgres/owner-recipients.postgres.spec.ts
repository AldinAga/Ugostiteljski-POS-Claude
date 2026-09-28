import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { OwnerRecipientsService } from '../../src/modules/notifications/owner-recipients.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Owner-facing pushes (guest requests, daily summary) go only to the tenant's
 * system owner/admin employees. Each excluded row below is rejected by exactly
 * one predicate, so deleting any single predicate fails this spec: the two
 * deliberately inconsistent rows (an employee of B holding A's owner role, an
 * employee of A holding B's owner role) are the only ones the two tenant
 * filters catch on their own.
 */
describe('OwnerRecipientsService.resolve', () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const ids: Record<string, string> = {};

  async function role(tenantId: string, name: string, isSystem: boolean): Promise<string> {
    const db = await getPostgresTestDb();
    const id = randomUUID();
    await db.execute(
      sql`insert into roles (id, tenant_id, name, is_system) values (${id}, ${tenantId}, ${name}, ${isSystem})`
    );
    return id;
  }

  async function employee(
    key: string,
    tenantId: string,
    roleId: string,
    isActive = true
  ): Promise<void> {
    const db = await getPostgresTestDb();
    const id = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name, is_active) values (${id}, ${tenantId}, ${key}, ${isActive})`
    );
    await db.execute(
      sql`insert into employee_roles (employee_id, role_id) values (${id}, ${roleId})`
    );
    ids[key] = id;
  }

  beforeAll(async () => {
    const db = await getPostgresTestDb();
    for (const t of [tenantA, tenantB]) {
      await db.execute(
        sql`insert into tenants (id, name, slug) values (${t}, 'Owners', ${'owners-' + t})`
      );
    }
    const ownerA = await role(tenantA, 'Owner', true);
    const adminA = await role(tenantA, 'Admin', true);
    const waiterA = await role(tenantA, 'Konobar', true);
    const fakeOwnerA = await role(tenantA, 'Owner', false);
    const ownerB = await role(tenantB, 'Owner', true);

    await employee('ownerA', tenantA, ownerA);
    await employee('adminA', tenantA, adminA);
    await employee('waiterA', tenantA, waiterA);
    await employee('fakeOwnerA', tenantA, fakeOwnerA);
    await employee('inactiveOwnerA', tenantA, ownerA, false);
    await employee('ownerB', tenantB, ownerB);
    // Inconsistent on purpose: only employees.tenant_id rejects this one.
    await employee('employeeOfBWithOwnerRoleOfA', tenantB, ownerA);
    // Inconsistent on purpose: only roles.tenant_id rejects this one.
    await employee('employeeOfAWithOwnerRoleOfB', tenantA, ownerB);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("returns exactly tenant A's active system owners and admins", async () => {
    const service = new OwnerRecipientsService((await getPostgresTestDb()) as any);
    const got = await service.resolve(tenantA);
    expect(got.sort()).toEqual([ids.ownerA, ids.adminA].sort());
  });

  it("returns tenant B's owner for tenant B, and nothing of A's", async () => {
    const service = new OwnerRecipientsService((await getPostgresTestDb()) as any);
    const got = await service.resolve(tenantB);
    expect(got).toEqual([ids.ownerB]);
  });
});
