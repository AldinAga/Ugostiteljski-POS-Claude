import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: every refusal here is a tenant or location predicate inside a SELECT.
 * A hand-rolled fake DB cannot evaluate those predicates, so a mocked test would stay green
 * with the predicate deleted. The foreign keys on device_pairing_codes do not check tenants,
 * so this code path is the only thing standing between tenant A and tenant B's gateway.
 */
describe('terminal pairing codes bound to a gateway (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  interface Fixture {
    tenantId: string;
    locA: string;
    locB: string;
    gatewayA: string;
    gatewayB: string;
    stationA: string;
    stationB: string;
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
    const loc = async (code: string) => {
      const id = randomUUID();
      await db.execute(
        sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
            values (${id}, ${tenantId}, ${le.rows[0].id}, ${label + code}, ${code})`
      );
      return id;
    };
    const gateway = async (locationId: string, status = 'active') => {
      const id = randomUUID();
      await db.execute(
        sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash, status)
            values (${id}, ${tenantId}, ${locationId}, 'site_gateway', 'Gateway', ${'c'.repeat(64)}, ${status}::device_status)`
      );
      return id;
    };
    const station = async (locationId: string) => {
      const id = randomUUID();
      await db.execute(
        sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
            values (${id}, ${tenantId}, ${locationId}, 'K', 'Kuhinja')`
      );
      return id;
    };
    const locA = await loc('L1');
    const locB = await loc('L2');
    return {
      tenantId,
      locA,
      locB,
      gatewayA: await gateway(locA),
      gatewayB: await gateway(locB),
      stationA: await station(locA),
      stationB: await station(locB),
    };
  }

  async function codeCount(tenantId: string): Promise<number> {
    const r: any = await db.execute(
      sql`select count(*)::int as n from device_pairing_codes where tenant_id = ${tenantId}`
    );
    return r.rows[0].n;
  }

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

  it('pos code without gatewayDeviceId is refused', async () => {
    const before = await codeCount(a.tenantId);
    await expect(
      service.generatePairingCode({ tenantId: a.tenantId, locationId: a.locA, deviceType: 'pos' })
    ).rejects.toThrow('Gateway nije pronađen za ovaj lokal.');
    expect(await codeCount(a.tenantId)).toBe(before);
  });

  it('gateway of another tenant is refused and no row is inserted', async () => {
    const before = await codeCount(a.tenantId);
    const err: any = await service
      .generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'pos',
        gatewayDeviceId: b.gatewayA,
      })
      .then(
        () => null,
        (e) => e
      );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('Gateway nije pronađen za ovaj lokal.');
    expect(await codeCount(a.tenantId)).toBe(before);
    expect(await codeCount(b.tenantId)).toBe(0);
  });

  it('a foreign tenant gateway row that points at THIS location is still refused', async () => {
    // device.location_id is a plain FK, so nothing stops a row of tenant B from naming tenant A's
    // location. The location predicate alone would wave it through; only the tenant predicate
    // refuses it.
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash)
          values (${id}, ${b.tenantId}, ${a.locA}, 'site_gateway', 'Tuđ', ${'e'.repeat(64)})`
    );
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'pos',
        gatewayDeviceId: id,
      })
    ).rejects.toThrow('Gateway nije pronađen za ovaj lokal.');
  });

  it('a foreign tenant station row that points at THIS location is still refused', async () => {
    const id = randomUUID();
    await db.execute(
      sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
          values (${id}, ${b.tenantId}, ${a.locA}, 'X', 'Tuđa kuhinja')`
    );
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'kds',
        gatewayDeviceId: a.gatewayA,
        kitchenStationId: id,
      })
    ).rejects.toThrow('Stanica ne pripada ovom lokalu.');
  });

  it('gateway of another location of the same tenant is refused', async () => {
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'pos',
        gatewayDeviceId: a.gatewayB,
      })
    ).rejects.toThrow('Gateway nije pronađen za ovaj lokal.');
  });

  it('an active device that is not a gateway cannot be named as the gateway', async () => {
    // Same tenant, same location, active, credentialed: only the device_type predicate stands
    // between a till and the right to vouch for other terminals.
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash, status)
          values (${id}, ${a.tenantId}, ${a.locA}, 'pos', 'Obična kasa', ${'f'.repeat(64)}, 'active')`
    );
    const before = await codeCount(a.tenantId);
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'pos',
        gatewayDeviceId: id,
      })
    ).rejects.toThrow('Gateway nije pronađen za ovaj lokal.');
    expect(await codeCount(a.tenantId)).toBe(before);
  });

  it('a revoked gateway is refused', async () => {
    const loc = a.locA;
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash, status)
          values (${id}, ${a.tenantId}, ${loc}, 'site_gateway', 'Opozvan', ${'d'.repeat(64)}, 'revoked')`
    );
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: loc,
        deviceType: 'pos',
        gatewayDeviceId: id,
      })
    ).rejects.toThrow('Gateway nije pronađen za ovaj lokal.');
  });

  it('kds code with a station of another location is refused', async () => {
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'kds',
        gatewayDeviceId: a.gatewayA,
        kitchenStationId: a.stationB,
      })
    ).rejects.toThrow('Stanica ne pripada ovom lokalu.');
  });

  it('kds code with a station of another tenant is refused', async () => {
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'kds',
        gatewayDeviceId: a.gatewayA,
        kitchenStationId: b.stationA,
      })
    ).rejects.toThrow('Stanica ne pripada ovom lokalu.');
  });

  it('a station on a non-kds code is refused', async () => {
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'pos',
        gatewayDeviceId: a.gatewayA,
        kitchenStationId: a.stationA,
      })
    ).rejects.toThrow('Stanica ne pripada ovom lokalu.');
  });

  it('stores authority, kitchen station and name on the grant', async () => {
    const res = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.locA,
      deviceType: 'kds',
      gatewayDeviceId: a.gatewayA,
      kitchenStationId: a.stationA,
      displayName: 'Kuhinja 1',
    });
    expect(res.displayCode).toBe(`${res.code.slice(0, 4)} ${res.code.slice(4)}`);
    const [row] = await db
      .select()
      .from(schema.devicePairingCodes)
      .where(eq(schema.devicePairingCodes.id, res.pairingCodeId));
    expect(row).toMatchObject({
      tenantId: a.tenantId,
      locationId: a.locA,
      deviceType: 'kds',
      authorityDeviceId: a.gatewayA,
      kitchenStationId: a.stationA,
      displayName: 'Kuhinja 1',
    });
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a backoffice_terminal code is still issued without a gateway', async () => {
    const res = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.locA,
      deviceType: 'backoffice_terminal',
    });
    expect(res.deviceType).toBe('backoffice_terminal');
  });

  it('a gatewayDeviceId on a non-terminal type is refused', async () => {
    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.locA,
        deviceType: 'print_agent',
        gatewayDeviceId: a.gatewayA,
      })
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
