import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DeviceController } from '../../src/modules/devices/device.controller';
import { DeviceService } from '../../src/modules/devices/device.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: the tenant predicate of the status read and of the revoke cascade lives
 * inside the statements, and a hand-rolled fake DB cannot evaluate it (a mocked test would stay
 * green with the predicate deleted). parent_device_id and location_id are plain foreign keys
 * that do not look at tenants, so these predicates are the only thing between two restaurants.
 */
describe('location status and the gateway revoke cascade (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  interface Fixture {
    tenantId: string;
    loc: string;
    gateway: string;
    station: string;
  }

  async function makeTenant(label: string): Promise<Fixture> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, ${label}, '{}'::jsonb, true) returning id`
    );
    const loc = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${loc}, ${tenantId}, ${le.rows[0].id}, ${label}, 'L1')`
    );
    const station = randomUUID();
    await db.execute(
      sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
          values (${station}, ${tenantId}, ${loc}, 'K', 'Pecenje')`
    );
    const gateway = await device(tenantId, loc, 'site_gateway', { credential: true });
    return { tenantId, loc, gateway, station };
  }

  async function device(
    tenantId: string,
    locationId: string,
    type: 'site_gateway' | 'pos' | 'kds',
    o: {
      parent?: string;
      credential?: boolean;
      lastSeenAt?: Date | null;
      station?: string;
      name?: string;
      status?: 'active' | 'revoked';
    } = {}
  ): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash,
                               parent_device_id, kitchen_station_id, last_seen_at, status)
          values (${id}, ${tenantId}, ${locationId}, ${type}::device_type, ${o.name ?? 'Uredjaj'},
                  ${o.credential ? 'c'.repeat(64) : null}, ${o.parent ?? null},
                  ${o.station ?? null}, ${o.lastSeenAt ?? null},
                  ${o.status ?? 'active'}::device_status)`
    );
    return id;
  }

  async function grant(
    f: Fixture,
    type: 'site_gateway' | 'pos' | 'kds',
    o: {
      redeemedAt?: Date;
      deviceId?: string;
      authority?: string;
      station?: string;
      ttlMs?: number;
    }
  ) {
    await db.execute(
      sql`insert into device_pairing_codes (id, tenant_id, location_id, device_type, code_hash,
                                            expires_at, redeemed_at, redeemed_device_id,
                                            authority_device_id, kitchen_station_id)
          values (${randomUUID()}, ${f.tenantId}, ${f.loc}, ${type}::device_type,
                  ${randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')},
                  ${new Date(Date.now() + (o.ttlMs ?? 600_000))}, ${o.redeemedAt ?? null},
                  ${o.deviceId ?? null}, ${o.authority ?? null}, ${o.station ?? null})`
    );
  }

  async function statusOf(id: string): Promise<string> {
    const r: any = await db.execute(sql`select status from devices where id = ${id}`);
    return r.rows[0].status;
  }

  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  let a: Fixture;
  let b: Fixture;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeviceService(db as any);
    a = await makeTenant('Alfa');
    b = await makeTenant('Beta');
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('location-status is tenant scoped', async () => {
    const till = await device(a.tenantId, a.loc, 'pos', { parent: a.gateway, name: 'Kasa 1' });
    await grant(a, 'pos', { redeemedAt: minutesAgo(5), deviceId: till, authority: a.gateway });

    // Positive control: the owner of the location sees it, so the empty answer below is the
    // predicate at work and not an empty fixture.
    const own = await service.locationStatus(a.tenantId, a.loc);
    expect(own.gateway).not.toBeNull();
    expect(own.terminals.map((t) => t.name)).toEqual(['Kasa 1']);

    const foreign = await service.locationStatus(b.tenantId, a.loc);
    expect(foreign).toEqual({ gateway: null, terminals: [], legacyTerminalCount: 0 });
  });

  it("the device read has its own tenant predicate: another tenant's rows on this location never show", async () => {
    const t = await makeTenant('Tudji');
    // Rows of tenant A that sit on tenant B's location (location_id is a plain foreign key).
    // Tenant B asking about its OWN location passes the location check, so only the predicate on
    // the device query stands between B and these rows.
    await device(a.tenantId, t.loc, 'pos', { credential: true, name: 'Tudja kasa' });
    await device(a.tenantId, t.loc, 'site_gateway', { credential: true, name: 'Tudji gateway' });
    await grant({ ...a, loc: t.loc }, 'pos', { authority: t.gateway, ttlMs: 600_000 });

    const own = await service.locationStatus(t.tenantId, t.loc);
    expect(own.gateway?.id).toBe(t.gateway);
    expect(own.terminals.map((x) => x.name)).not.toContain('Tudja kasa');
    expect(own.terminals).toHaveLength(0);
  });

  it('a malformed locationId answers the empty shape instead of a database error', async () => {
    await expect(service.locationStatus(a.tenantId, 'not-a-uuid')).resolves.toEqual({
      gateway: null,
      terminals: [],
      legacyTerminalCount: 0,
    });
  });

  it('bare GET /devices still returns an array', async () => {
    const rows = await service.findByTenant(a.tenantId);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    // The new route is a separate handler, declared before ":id" so it is not read as an id.
    const names = Object.getOwnPropertyNames(DeviceController.prototype);
    expect(Reflect.getMetadata('path', DeviceController.prototype.locationStatus)).toBe(
      'location-status'
    );
    expect(names.indexOf('locationStatus')).toBeLessThan(names.indexOf('findById'));
    const controller = new DeviceController(service, {} as any, {} as any, {} as any);
    expect(Array.isArray(await controller.findAll({ tenantId: a.tenantId }))).toBe(true);
  });

  it('derives the status from cloud time and the claim, never from a guess', async () => {
    const t = await makeTenant('Status');
    const gwGrantAt = minutesAgo(60);
    await grant(t, 'site_gateway', { redeemedAt: gwGrantAt, deviceId: t.gateway });
    const claimed = (
      name: string,
      seen: Date | null,
      redeemedAt = minutesAgo(30),
      type: 'pos' | 'kds' = 'pos'
    ) =>
      device(t.tenantId, t.loc, type, { parent: t.gateway, lastSeenAt: seen, name }).then(
        async (id) => {
          await grant(t, type, { redeemedAt, deviceId: id, authority: t.gateway });
          return id;
        }
      );
    // Never heard after the claim; heard before the claim only; fresh; stale.
    await claimed('Cekanje', null);
    await claimed('Pre koda', minutesAgo(40));
    await claimed('Sveza', minutesAgo(0.2));
    await claimed('Stara', minutesAgo(9));
    // A till code issued before codes were retired, still live, and an expired one: neither is a
    // device, and no gateway can redeem one now, so neither is listed as waiting for anything.
    await grant(t, 'kds', { authority: t.gateway, station: t.station });
    await grant(t, 'pos', { authority: t.gateway, ttlMs: -1000 });

    const res = await service.locationStatus(t.tenantId, t.loc);
    const byName = Object.fromEntries(res.terminals.map((x) => [x.name, x]));
    expect(byName['Cekanje'].status).toBe('linked');
    expect(byName['Pre koda'].status).toBe('linked');
    expect(byName['Sveza'].status).toBe('online');
    expect(byName['Stara'].status).toBe('offline');
    expect(byName['Stara'].lastSeenAt).not.toBeNull();
    expect(res.terminals.map((x) => x.name).sort()).toEqual([
      'Cekanje',
      'Pre koda',
      'Stara',
      'Sveza',
    ]);
    // The gateway was redeemed but has not reported since: linked, not online.
    expect(res.gateway?.status).toBe('linked');
  });

  it('revoking a gateway revokes its terminals in the same transaction', async () => {
    const t = await makeTenant('Kaskada');
    const t1 = await device(t.tenantId, t.loc, 'pos', { parent: t.gateway });
    const t2 = await device(t.tenantId, t.loc, 'kds', { parent: t.gateway });
    const other = await device(t.tenantId, t.loc, 'site_gateway', { credential: true });
    const otherChild = await device(t.tenantId, t.loc, 'pos', { parent: other });

    await service.revoke(t.gateway, t.tenantId);

    expect(await statusOf(t.gateway)).toBe('revoked');
    expect(await statusOf(t1)).toBe('revoked');
    expect(await statusOf(t2)).toBe('revoked');
    // A terminal of another gateway is not this gateway's to take down.
    expect(await statusOf(otherChild)).toBe('active');
    expect(await statusOf(other)).toBe('active');
  });

  it('"Zameni gateway" revokes every active gateway of the location, with their terminals', async () => {
    const t = await makeTenant('Zamena');
    const t1 = await device(t.tenantId, t.loc, 'pos', { parent: t.gateway });
    // An older gateway the status read never shows (only the newest is listed) but still active.
    const older = await device(t.tenantId, t.loc, 'site_gateway', { credential: true });
    const olderChild = await device(t.tenantId, t.loc, 'kds', { parent: older });
    // Another location of the same tenant, and another tenant: neither is touched.
    const loc2 = randomUUID();
    const le: any = await db.execute(
      sql`select id from legal_entities where tenant_id = ${t.tenantId} limit 1`
    );
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${loc2}, ${t.tenantId}, ${le.rows[0].id}, 'Drugi', 'L2')`
    );
    const elsewhere = await device(t.tenantId, loc2, 'site_gateway', { credential: true });
    const stranger = await makeTenant('Tudji');

    const result: any = await service.replaceGateway(t.gateway, t.tenantId);

    expect(result.revokedGatewayIds.sort()).toEqual([t.gateway, older].sort());
    for (const id of [t.gateway, t1, older, olderChild]) expect(await statusOf(id)).toBe('revoked');
    expect(await statusOf(elsewhere)).toBe('active');
    expect(await statusOf(stranger.gateway)).toBe('active');
    // Another tenant cannot use it on this tenant's gateway.
    await expect(service.replaceGateway(stranger.gateway, t.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(await statusOf(stranger.gateway)).toBe('active');
  });

  it('a second revoke answers with the revoked device and leaves revoked_at alone', async () => {
    const t = await makeTenant('Dvaput');
    const till = await device(t.tenantId, t.loc, 'pos', { parent: t.gateway });
    const first: any = await service.revoke(till, t.tenantId);
    expect(first.status).toBe('revoked');
    const before: any = await db.execute(sql`select revoked_at from devices where id = ${till}`);

    const second: any = await service.revoke(till, t.tenantId);
    expect(second.status).toBe('revoked');
    const after: any = await db.execute(sql`select revoked_at from devices where id = ${till}`);
    expect(after.rows[0].revoked_at).toEqual(before.rows[0].revoked_at);
    // An unknown id is still a 404, so "already revoked" and "never existed" stay different.
    await expect(service.revoke(randomUUID(), t.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it("revoke of another tenant's gateway is 404 and cascades nothing", async () => {
    const victim = await makeTenant('Zrtva');
    const child = await device(victim.tenantId, victim.loc, 'pos', { parent: victim.gateway });
    // Corrupt-by-design row: a child that points at the victim's gateway but carries ANOTHER
    // tenant. Only the tenant predicate on the cascade keeps the first revoke below from
    // touching it, so this is the row that makes the predicate observable.
    const foreignChild = await device(b.tenantId, b.loc, 'pos', { parent: victim.gateway });

    await expect(service.revoke(victim.gateway, b.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(await statusOf(victim.gateway)).toBe('active');
    expect(await statusOf(child)).toBe('active');
    expect(await statusOf(foreignChild)).toBe('active');

    // The legitimate revoke takes the tenant's own child and leaves the foreign one alone.
    await service.revoke(victim.gateway, victim.tenantId);
    expect(await statusOf(child)).toBe('revoked');
    expect(await statusOf(foreignChild)).toBe('active');
  });
});
