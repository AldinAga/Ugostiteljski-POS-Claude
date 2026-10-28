import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Tills and kitchen screens are no longer issued codes: they ask their gateway to be approved and
 * the owner approves them (approveTerminalRequest). Real SQL on purpose: "nothing was stored" is
 * a count of real rows, which a mocked insert could only ever claim.
 */
describe('till and kitchen-screen codes are retired (Postgres)', () => {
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
    const gateway = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash)
          values (${gateway}, ${tenantId}, ${loc}, 'site_gateway', 'Gateway', ${'c'.repeat(64)})`
    );
    const station = randomUUID();
    await db.execute(
      sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
          values (${station}, ${tenantId}, ${loc}, 'K', 'Kuhinja')`
    );
    return { tenantId, loc, gateway, station };
  }

  async function codeCount(tenantId: string): Promise<number> {
    const r: any = await db.execute(
      sql`select count(*)::int as n from device_pairing_codes where tenant_id = ${tenantId}`
    );
    return r.rows[0].n;
  }

  async function refusal(p: Promise<unknown>) {
    const err: any = await p.then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(BadRequestException);
    return err.getResponse();
  }

  let a: Fixture;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeviceService(db as any);
    a = await makeTenant('Alfa');
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it.each(['pos', 'kds'] as const)(
    'a %s code is refused with USE_DEVICE_APPROVAL and no row is stored, even naming a real gateway',
    async (deviceType) => {
      const before = await codeCount(a.tenantId);
      const resp = await refusal(
        service.generatePairingCode({
          tenantId: a.tenantId,
          locationId: a.loc,
          deviceType,
          gatewayDeviceId: a.gateway,
          ...(deviceType === 'kds' ? { kitchenStationId: a.station } : {}),
        })
      );
      expect(resp).toMatchObject({ code: 'USE_DEVICE_APPROVAL' });
      expect(await codeCount(a.tenantId)).toBe(before);
    }
  );

  it('a backoffice_terminal code is still issued, bound to no gateway and no station', async () => {
    const res = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.loc,
      deviceType: 'backoffice_terminal',
      displayName: 'Kancelarija',
    });
    expect(res.displayCode).toBe(`${res.code.slice(0, 4)} ${res.code.slice(4)}`);
    const [row] = await db
      .select()
      .from(schema.devicePairingCodes)
      .where(eq(schema.devicePairingCodes.id, res.pairingCodeId));
    expect(row).toMatchObject({
      tenantId: a.tenantId,
      locationId: a.loc,
      deviceType: 'backoffice_terminal',
      authorityDeviceId: null,
      kitchenStationId: null,
      displayName: 'Kancelarija',
    });
  });

  it('a gateway or station on any other type is refused and stores nothing', async () => {
    const before = await codeCount(a.tenantId);
    const retired = await refusal(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.loc,
        deviceType: 'print_agent',
        gatewayDeviceId: a.gateway,
      })
    );
    // It says the field is retired, not that a perfectly real gateway was not found.
    expect(retired).toMatchObject({ code: 'TERMINAL_FIELDS_RETIRED' });
    const stationRetired = await refusal(
      service.generatePairingCode({
        tenantId: a.tenantId,
        locationId: a.loc,
        deviceType: 'backoffice_terminal',
        kitchenStationId: a.station,
      })
    );
    expect(stationRetired).toMatchObject({ code: 'TERMINAL_FIELDS_RETIRED' });
    expect(await codeCount(a.tenantId)).toBe(before);
  });
});
