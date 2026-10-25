import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { GatewayTerminalGuard } from '../../src/common/auth/gateway-terminal.guard';
import { isKdsTerminalActive } from '../../src/common/auth/gateway-terminal-status';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The terminal lookup is one WHERE clause (this id, a child of THIS gateway, in THIS gateway's
 * tenant, active, a till or a kitchen screen, in the gateway's location). Every refusal below is
 * one predicate of it, evaluated by real SQL, so deleting a predicate from the guard fails the
 * matching test; the first test is the control that the same request is accepted when none of
 * them is violated.
 */
describe('GatewayTerminalGuard against real SQL (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let guard: GatewayTerminalGuard;

  const sha = (v: string) => createHash('sha256').update(v).digest('hex');

  async function makeTenant(): Promise<string> {
    const id = randomUUID();
    await db.execute(sql`insert into tenants (id, name, slug) values (${id}, 'gt', ${'gt-' + id})`);
    return id;
  }

  async function makeLocation(tenantId: string): Promise<string> {
    // One default legal entity per tenant; a second location of the tenant reuses it.
    const existing: any = await db.execute(
      sql`select id from legal_entities where tenant_id = ${tenantId} limit 1`
    );
    const le: any = existing.rows.length
      ? existing
      : await db.execute(
          sql`insert into legal_entities (tenant_id, name, address, is_default)
              values (${tenantId}, 'Firma', '{}'::jsonb, true) returning id`
        );
    const id = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${id}, ${tenantId}, ${le.rows[0].id}, 'Lokal', ${'L-' + id.slice(0, 8)})`
    );
    return id;
  }

  async function makeGateway(tenantId: string, locationId: string | null) {
    const id = randomUUID();
    const credential = randomBytes(16).toString('hex');
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash)
          values (${id}, ${tenantId}, ${locationId}, 'site_gateway', 'Gateway', ${sha(credential)})`
    );
    return { id, credential };
  }

  async function makeTerminal(
    parent: string,
    tenantId: string,
    locationId: string | null,
    type: 'pos' | 'kds' | 'print_agent' = 'kds'
  ): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, parent_device_id)
          values (${id}, ${tenantId}, ${locationId}, ${type}, 'Ekran', ${parent})`
    );
    return id;
  }

  async function authenticate(gw: { id: string; credential: string }, terminalId: string) {
    const request: any = {
      ip: `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
      headers: {
        'x-device-id': gw.id,
        'x-device-credential': gw.credential,
        'x-terminal-id': terminalId,
      },
    };
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }),
    } as unknown as ExecutionContext;
    const outcome = await guard.canActivate(context).then(
      () => 'ok' as const,
      (e) => e
    );
    return { outcome, request };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    guard = new GatewayTerminalGuard(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('accepts an active kds child of an active gateway, with tenant and location from stored rows', async () => {
    const tenant = await makeTenant();
    const loc = await makeLocation(tenant);
    const gw = await makeGateway(tenant, loc);
    const t = await makeTerminal(gw.id, tenant, loc);

    const { outcome, request } = await authenticate(gw, t);

    expect(outcome).toBe('ok');
    expect(request.gatewayTerminal).toMatchObject({
      gatewayId: gw.id,
      terminalId: t,
      terminalType: 'kds',
      tenantId: tenant,
      locationId: loc,
    });
    expect(request.tenantId).toBe(tenant);
  });

  const refusals: Array<[string, () => Promise<{ gw: any; terminalId: string }>]> = [
    [
      'a terminal that is a child of another gateway of the same tenant',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const mine = await makeGateway(tenant, loc);
        const theirs = await makeGateway(tenant, loc);
        return { gw: mine, terminalId: await makeTerminal(theirs.id, tenant, loc) };
      },
    ],
    [
      'a child of this gateway that belongs to another tenant',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        const stranger = await makeTenant();
        const strangerLoc = await makeLocation(stranger);
        return { gw, terminalId: await makeTerminal(gw.id, stranger, strangerLoc) };
      },
    ],
    [
      'a revoked terminal',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        const t = await makeTerminal(gw.id, tenant, loc);
        await db.execute(sql`update devices set status = 'revoked' where id = ${t}`);
        return { gw, terminalId: t };
      },
    ],
    [
      'a terminal of a revoked gateway',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        const t = await makeTerminal(gw.id, tenant, loc);
        await db.execute(sql`update devices set status = 'revoked' where id = ${gw.id}`);
        return { gw, terminalId: t };
      },
    ],
    [
      'a child that is neither a till nor a kitchen screen',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        return { gw, terminalId: await makeTerminal(gw.id, tenant, loc, 'print_agent') };
      },
    ],
    [
      'a terminal in another location than its gateway',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const otherLoc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        return { gw, terminalId: await makeTerminal(gw.id, tenant, otherLoc) };
      },
    ],
    [
      'a terminal with no location',
      async () => {
        const tenant = await makeTenant();
        const gw = await makeGateway(tenant, null);
        return { gw, terminalId: await makeTerminal(gw.id, tenant, null) };
      },
    ],
    [
      'the gateway id presented as the terminal id',
      async () => {
        const tenant = await makeTenant();
        const loc = await makeLocation(tenant);
        const gw = await makeGateway(tenant, loc);
        return { gw, terminalId: gw.id };
      },
    ],
  ];

  it.each(refusals)('answers the uniform 401 for %s', async (_name, build) => {
    const { gw, terminalId } = await build();

    const { outcome, request } = await authenticate(gw, terminalId);

    expect(outcome).toBeInstanceOf(UnauthorizedException);
    expect(outcome.getResponse()).toMatchObject({ message: 'Invalid device credential' });
    expect(request.gatewayTerminal).toBeUndefined();
    expect(request.tenantId).toBeUndefined();
  });

  describe('isKdsTerminalActive (the WebSocket re-check)', () => {
    async function world() {
      const tenant = await makeTenant();
      const loc = await makeLocation(tenant);
      const gw = await makeGateway(tenant, loc);
      const terminalId = await makeTerminal(gw.id, tenant, loc);
      return { tenant, loc, gw, terminalId };
    }
    const check = (w: { tenant: string; loc: string; terminalId: string }, over: any = {}) =>
      isKdsTerminalActive(db as any, {
        tenantId: w.tenant,
        terminalId: w.terminalId,
        locationId: w.loc,
        ...over,
      });

    it('is true for an active terminal of an active gateway', async () => {
      expect(await check(await world())).toBe(true);
    });

    it('is false once the terminal is revoked', async () => {
      const w = await world();
      await db.execute(sql`update devices set status = 'revoked' where id = ${w.terminalId}`);
      expect(await check(w)).toBe(false);
    });

    it('is false once the gateway is revoked, though the terminal row is still active', async () => {
      const w = await world();
      await db.execute(sql`update devices set status = 'revoked' where id = ${w.gw.id}`);
      expect(await check(w)).toBe(false);
    });

    it('is false for another tenant, another location, or a terminal that is not a kitchen screen', async () => {
      const w = await world();
      expect(await check(w, { tenantId: await makeTenant() })).toBe(false);
      expect(await check(w, { locationId: await makeLocation(w.tenant) })).toBe(false);
      const till = await makeTerminal(w.gw.id, w.tenant, w.loc, 'pos');
      expect(await check({ ...w, terminalId: till })).toBe(false);
    });
  });
});
