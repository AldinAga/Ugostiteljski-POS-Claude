import { ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeController } from '../../src/modules/auth/employee.controller';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { PinAttemptLimiter } from '../../src/modules/auth/pin-attempt-limiter';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { RoleService } from '../../src/modules/auth/role.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The real EmployeeService.findByPin, the real RbacService and the real controller against SQL:
 * what the in-memory e2e tier can only simulate. A legacy employee (a PIN hash but no lookup
 * digest) must not log in by PIN, and a PIN only counts as a manager's when the employee holds
 * settings.manage in THIS restaurant.
 */
describe('PIN-only login and the manager PIN against real SQL', () => {
  const KEY = 'verify-pin-terminal-spec-key-0123456789';
  const hasher = new PasswordHasherService();
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let employees: EmployeeService;
  let rbac: RbacService;
  let roles: RoleService;
  let controller: EmployeeController;

  async function tenant(label: string): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${id}, ${label}, ${label + '-' + id})`
    );
    return id;
  }

  async function employee(tenantId: string, code: string, pin: string, role?: string) {
    const id = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name, employee_code, is_active) values (${id}, ${tenantId}, ${code}, ${code}, true)`
    );
    await employees.setPin(tenantId, id, pin);
    if (role)
      await db.execute(
        sql`insert into employee_roles (employee_id, role_id) values (${id}, ${role})`
      );
    return id;
  }

  const terminalOf = (tenantId: string, type: 'pos' | 'kds', locationId = 'loc-1') => ({
    gatewayId: randomUUID(),
    terminalId: randomUUID(),
    terminalType: type,
    tenantId,
    locationId,
    kitchenStationId: null,
  });
  const req = (terminal: unknown) => ({ gatewayTerminal: terminal }) as any;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    employees = new EmployeeService(db as any, hasher, KEY);
    rbac = new RbacService(db as any);
    roles = new RoleService(db as any);
    controller = new EmployeeController(
      employees,
      {
        issueAccessToken: () => ({ token: 't', expiresIn: 900 }),
        verifyAccessToken: () => null,
      } as any,
      { isCookieCapable: () => false } as any,
      {} as any,
      {} as any,
      { log: jest.fn() } as any,
      rbac,
      new PinAttemptLimiter(),
      { get: () => false } as any
    );
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('a legacy PIN (hash, no lookup digest) cannot log in by PIN, and the answer says who can fix it', async () => {
    const t = await tenant('legacy');
    const id = await employee(t, 'L1', '4821');
    // Back to what an upgraded database holds: the hash is there, the lookup digest is not.
    await db.execute(sql`update employees set pin_lookup = null where id = ${id}`);

    const res: any = await controller.verifyPin({ pin: '4821' }, req(terminalOf(t, 'pos')));

    expect(res.verified).toBe(false);
    expect(res.accessToken).toBeUndefined();
    expect(res.message).toContain('Postavi PIN');
  });

  it("a PIN of another restaurant's employee does not log in on this restaurant's till", async () => {
    const a = await tenant('till-a');
    const b = await tenant('till-b');
    await employee(b, 'B1', '6120');
    const res: any = await controller.verifyPin(
      { tenantId: b, pin: '6120' } as any,
      req(terminalOf(a, 'pos'))
    );
    expect(res.verified).toBe(false);
  });

  it('logs in the right employee, and refuses one bound to another location', async () => {
    const t = await tenant('loc');
    const id = await employee(t, 'C1', '5731');
    expect(await controller.verifyPin({ pin: '5731' }, req(terminalOf(t, 'pos')))).toMatchObject({
      verified: true,
      employeeId: id,
    });
    const locId = randomUUID();
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${t}, 'Firma', '{}'::jsonb, true) returning id`
    );
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locId}, ${t}, ${le.rows[0].id}, 'Drugi', ${'L-' + locId.slice(0, 8)})`
    );
    const bound = await employee(t, 'C2', '5732');
    await db.execute(sql`update employees set location_id = ${locId} where id = ${bound}`);
    const res: any = await controller.verifyPin(
      { pin: '5732' },
      req(terminalOf(t, 'pos', 'loc-1'))
    );
    expect(res.verified).toBe(false);
  });

  it('verify-manager-pin: settings.manage in this restaurant allows, a waiter and another restaurant do not', async () => {
    const t = await tenant('mgr');
    const other = await tenant('mgr-other');
    const managerRole = await roles.create({
      tenantId: t,
      name: 'Sef smene',
      permissions: { 'settings.manage': true },
    });
    const waiterRole = await roles.create({
      tenantId: t,
      name: 'Konobar',
      permissions: { 'orders.create': true },
    });
    const otherRole = await roles.create({
      tenantId: other,
      name: 'Sef',
      permissions: { 'settings.manage': true },
    });
    await employee(t, 'M1', '8301', managerRole.id);
    await employee(t, 'W1', '8302', waiterRole.id);
    await employee(other, 'O1', '8303', otherRole.id);
    const kds = terminalOf(t, 'kds');

    expect(await controller.verifyManagerPin({ pin: '8301' }, req(kds))).toEqual({ allowed: true });
    expect(await controller.verifyManagerPin({ pin: '8302' }, req(kds))).toEqual({
      allowed: false,
    });
    expect(await controller.verifyManagerPin({ pin: '8303' }, req(kds))).toEqual({
      allowed: false,
    });
    await expect(
      controller.verifyManagerPin({ pin: '8301' }, req(terminalOf(t, 'pos')))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
