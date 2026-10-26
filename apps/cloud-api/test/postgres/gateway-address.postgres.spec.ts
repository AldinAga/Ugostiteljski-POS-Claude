import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { LocateService } from '../../src/modules/onboarding/locate.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: "only this restaurant's, and this branch's, gateway" is a pair of
 * predicates, and a hand-rolled fake DB cannot evaluate them, so a mocked test would stay green
 * with either predicate deleted.
 */
describe('gateway-address is tenant and location scoped (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: LocateService;

  async function makeTenant(label: string) {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, ${label}, '{}'::jsonb, true) returning id`
    );
    return { tenantId, legalEntityId: le.rows[0].id as string };
  }

  async function makeLocation(t: { tenantId: string; legalEntityId: string }, code: string) {
    const id = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${id}, ${t.tenantId}, ${t.legalEntityId}, ${code}, ${code})`
    );
    return id;
  }

  async function makeDevice(
    tenantId: string,
    locationId: string | null,
    opts: {
      type?: 'site_gateway' | 'pos';
      lanUrls: string[] | null;
      status?: 'active' | 'revoked';
      seenAgoMs?: number;
    }
  ) {
    const seen = new Date(Date.now() - (opts.seenAgoMs ?? 1000));
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash, lan_urls, status, last_seen_at)
          values (${randomUUID()}, ${tenantId}, ${locationId}, ${opts.type ?? 'site_gateway'}, 'Uredjaj',
                  ${'c'.repeat(64)}, ${opts.lanUrls ? JSON.stringify(opts.lanUrls) : null}::jsonb,
                  ${opts.status ?? 'active'}, ${seen})`
    );
  }

  async function makeEmployee(tenantId: string, locationId: string | null) {
    const id = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, location_id, first_name) values (${id}, ${tenantId}, ${locationId}, 'Test')`
    );
    return id;
  }

  /** A tenant with one location and one gateway, plus an employee of that location. */
  async function singleBranch(label: string, lanUrls: string[] | null, status?: 'revoked') {
    const t = await makeTenant(label);
    const loc = await makeLocation(t, 'L1');
    await makeDevice(t.tenantId, loc, { lanUrls, status });
    return { ...t, loc, employee: await makeEmployee(t.tenantId, loc) };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new LocateService(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("answers the caller's own gateway origin and never another tenant's", async () => {
    const a = await singleBranch('Alfa', ['http://192.168.1.50:3100']);
    const b = await singleBranch('Beta', ['http://192.168.7.7:3100']);

    await expect(service.gatewayAddress(a.tenantId, a.employee)).resolves.toEqual({
      url: 'http://192.168.1.50:3100',
    });
    await expect(service.gatewayAddress(b.tenantId, b.employee)).resolves.toEqual({
      url: 'http://192.168.7.7:3100',
    });
    // An employee id of another tenant is not resolved through the caller's tenant.
    await expect(service.gatewayAddress(a.tenantId, b.employee)).resolves.toEqual({ url: null });
  });

  it('two locations: each employee gets the gateway of their own location', async () => {
    const t = await makeTenant('Dvije');
    const locA = await makeLocation(t, 'A');
    const locB = await makeLocation(t, 'B');
    // B's gateway was seen more recently, so a tenant-wide "latest" pick would hand it to A.
    await makeDevice(t.tenantId, locA, {
      lanUrls: ['http://192.168.1.10:3100'],
      seenAgoMs: 60_000,
    });
    await makeDevice(t.tenantId, locB, { lanUrls: ['http://192.168.2.20:3100'], seenAgoMs: 1_000 });
    const inA = await makeEmployee(t.tenantId, locA);
    const inB = await makeEmployee(t.tenantId, locB);

    await expect(service.gatewayAddress(t.tenantId, inA)).resolves.toEqual({
      url: 'http://192.168.1.10:3100',
    });
    await expect(service.gatewayAddress(t.tenantId, inB)).resolves.toEqual({
      url: 'http://192.168.2.20:3100',
    });
  });

  it('an employee without a location gets null when gateways sit in several locations', async () => {
    const t = await makeTenant('Bez');
    const locA = await makeLocation(t, 'A');
    const locB = await makeLocation(t, 'B');
    await makeDevice(t.tenantId, locA, { lanUrls: ['http://192.168.1.10:3100'] });
    await makeDevice(t.tenantId, locB, { lanUrls: ['http://192.168.2.20:3100'] });
    const nobody = await makeEmployee(t.tenantId, null);

    await expect(service.gatewayAddress(t.tenantId, nobody)).resolves.toEqual({ url: null });
  });

  it('an employee without a location gets the URL when the tenant has one location', async () => {
    const t = await makeTenant('Jedna');
    const loc = await makeLocation(t, 'A');
    await makeDevice(t.tenantId, loc, { lanUrls: ['http://192.168.1.10:3100'] });
    const nobody = await makeEmployee(t.tenantId, null);

    await expect(service.gatewayAddress(t.tenantId, nobody)).resolves.toEqual({
      url: 'http://192.168.1.10:3100',
    });
  });

  it('a device that is not a gateway is never returned, even with lan_urls', async () => {
    const t = await makeTenant('Pos');
    const loc = await makeLocation(t, 'A');
    await makeDevice(t.tenantId, loc, { type: 'pos', lanUrls: ['http://192.168.5.5:3100'] });
    const emp = await makeEmployee(t.tenantId, loc);

    await expect(service.gatewayAddress(t.tenantId, emp)).resolves.toEqual({ url: null });
  });

  it('a tenant without a gateway gets null, even though another tenant has one', async () => {
    await singleBranch('Gama', ['http://192.168.9.9:3100']);
    const t = await makeTenant('Delta');
    const loc = await makeLocation(t, 'A');
    const emp = await makeEmployee(t.tenantId, loc);

    await expect(service.gatewayAddress(t.tenantId, emp)).resolves.toEqual({ url: null });
  });

  it('a revoked gateway, no stored address and empty ids give null', async () => {
    const revoked = await singleBranch('Revoked', ['http://192.168.2.2:3100'], 'revoked');
    const blank = await singleBranch('Blank', null);

    await expect(service.gatewayAddress(revoked.tenantId, revoked.employee)).resolves.toEqual({
      url: null,
    });
    await expect(service.gatewayAddress(blank.tenantId, blank.employee)).resolves.toEqual({
      url: null,
    });
    await expect(service.gatewayAddress('', blank.employee)).resolves.toEqual({ url: null });
    await expect(service.gatewayAddress(blank.tenantId, '')).resolves.toEqual({ url: null });
  });

  it('skips a stored address that fails the start-page rule and keeps only the origin', async () => {
    const t = await makeTenant('Mixed');
    const loc = await makeLocation(t, 'A');
    await makeDevice(t.tenantId, loc, {
      lanUrls: ['http://evil.example.com', 'http://10.0.0.2:3100/kasa/?x=1'],
    });
    const emp = await makeEmployee(t.tenantId, loc);
    const bad = await singleBranch('Bad', ['http://8.8.8.8:3100']);

    await expect(service.gatewayAddress(t.tenantId, emp)).resolves.toEqual({
      url: 'http://10.0.0.2:3100',
    });
    await expect(service.gatewayAddress(bad.tenantId, bad.employee)).resolves.toEqual({
      url: null,
    });
  });
});
