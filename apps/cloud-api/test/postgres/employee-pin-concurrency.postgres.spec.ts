import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Two employees of one restaurant racing for the same PIN: the unique index is the claim, so
 * exactly one UPDATE wins and the other answers PIN_TAKEN. Only meaningful against a real server
 * (see concurrency-guard.ts), so skipped when DATABASE_URL is unset (PGlite tier).
 */
const maybe = process.env.DATABASE_URL ? describe : describe.skip;

maybe('employee PIN claim under real concurrency', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('exactly one of two simultaneous setPin calls wins', async () => {
    const service = new EmployeeService(
      db as any,
      new PasswordHasherService(),
      'employee-pin-race-key-0123456789abcdef'
    );
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Race', ${'race-' + tenantId})`
    );
    const [x, y] = await db
      .insert(schema.employees)
      .values([
        { tenantId, firstName: 'X', lastName: 'X', employeeCode: 'X1' },
        { tenantId, firstName: 'Y', lastName: 'Y', employeeCode: 'Y1' },
      ])
      .returning();

    const results = await Promise.allSettled([
      service.setPin(tenantId, x.id, '6060'),
      service.setPin(tenantId, y.id, '6060'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
  });
});
