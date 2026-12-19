import { count, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A typed pairing code for a site_gateway used to be accepted without a location, so a gateway
 * could be registered with devices.location_id NULL. It now needs a location of the caller's
 * tenant; other device types keep the optional one.
 */
describe('Gateway pairing code needs a location (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeviceService(db);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function tenantWithLocation() {
    const suffix = `gwl-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    return { tenantId: tenant.id as string, locationId: location.id as string };
  }
  const codes = async (tenantId: string) =>
    (
      await db
        .select({ n: count() })
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.tenantId, tenantId))
    )[0].n;

  it.each([undefined, null, '', '  '])(
    'site_gateway without a location (%p) is a 400 and stores no code',
    async (locationId) => {
      const a = await tenantWithLocation();

      await expect(
        service.generatePairingCode({
          tenantId: a.tenantId,
          deviceType: 'site_gateway',
          locationId: locationId as any,
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(await codes(a.tenantId)).toBe(0);
    }
  );

  it("another tenant's location is refused and stores no code", async () => {
    const a = await tenantWithLocation();
    const b = await tenantWithLocation();

    await expect(
      service.generatePairingCode({
        tenantId: a.tenantId,
        deviceType: 'site_gateway',
        locationId: b.locationId,
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(await codes(a.tenantId)).toBe(0);
  });

  it('a gateway code with the tenant location is issued, and the redeemed device carries that location', async () => {
    const a = await tenantWithLocation();

    const issued = await service.generatePairingCode({
      tenantId: a.tenantId,
      deviceType: 'site_gateway',
      locationId: a.locationId,
    });
    const redeemed = await service.redeemPairingCode({ code: issued.code, name: 'GW' });

    const [device] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.id, redeemed.deviceId));
    expect(device.locationId).toBe(a.locationId);
  });

  it('other device types are unchanged: a code without a location is still issued', async () => {
    const a = await tenantWithLocation();

    const issued = await service.generatePairingCode({
      tenantId: a.tenantId,
      deviceType: 'owner_mobile',
    });

    expect(issued.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(await codes(a.tenantId)).toBe(1);
  });
});
