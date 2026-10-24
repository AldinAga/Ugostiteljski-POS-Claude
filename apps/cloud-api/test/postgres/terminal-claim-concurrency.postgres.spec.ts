import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { generatePairingCode } from '@pos/contracts';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import type { AuthenticatedGateway } from '../../src/modules/devices/gateway-device-auth.guard';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose. Every refusal here is a predicate inside the claiming UPDATE (authority,
 * tenant, single use, expiry); a hand-rolled fake DB cannot evaluate those, so a mocked test
 * stays green with the predicate deleted. The foreign keys on device_pairing_codes do not look
 * at tenants, so the UPDATE's WHERE is the only thing between a till in one restaurant and a
 * grant issued for another.
 */
describe('a gateway claims a terminal grant (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  interface Fixture {
    tenantId: string;
    loc1: string;
    loc2: string;
    gw1: AuthenticatedGateway;
    gw2: AuthenticatedGateway;
    station1: string;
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
    const gateway = async (locationId: string): Promise<AuthenticatedGateway> => {
      const id = randomUUID();
      await db.execute(
        sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash)
            values (${id}, ${tenantId}, ${locationId}, 'site_gateway', 'Gateway', ${'c'.repeat(64)})`
      );
      return { id, tenantId, locationId };
    };
    const loc1 = await loc('L1');
    const loc2 = await loc('L2');
    const stationId = randomUUID();
    await db.execute(
      sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
          values (${stationId}, ${tenantId}, ${loc1}, 'K', 'Kuhinja')`
    );
    return {
      tenantId,
      loc1,
      loc2,
      gw1: await gateway(loc1),
      gw2: await gateway(loc2),
      station1: stationId,
    };
  }

  async function deviceCount(tenantId: string): Promise<number> {
    const r: any = await db.execute(
      sql`select count(*)::int as n from devices where tenant_id = ${tenantId}`
    );
    return r.rows[0].n;
  }

  async function grantRow(pairingCodeId: string) {
    const [row] = await db
      .select()
      .from(schema.devicePairingCodes)
      .where(eq(schema.devicePairingCodes.id, pairingCodeId));
    return row;
  }

  async function posGrant(f: Fixture, extra: { displayName?: string } = {}) {
    return service.generatePairingCode({
      tenantId: f.tenantId,
      locationId: f.loc1,
      deviceType: 'pos',
      gatewayDeviceId: f.gw1.id,
      ...extra,
    });
  }

  async function refusal(p: Promise<unknown>) {
    const err: any = await p.then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(BadRequestException);
    return err.getResponse();
  }

  const INVALID = { code: 'INVALID_CODE', message: 'Kod nije ispravan ili je istekao.' };
  const OTHER = { code: 'CODE_OTHER_LOCATION', message: 'Ovaj kod je napravljen za drugi lokal.' };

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

  it('claim by another gateway is refused and leaves the grant unclaimed', async () => {
    const grant = await posGrant(a);
    const before = await deviceCount(a.tenantId);

    // Same tenant, other location.
    expect(await refusal(service.claimTerminalGrant(a.gw2, { code: grant.code }))).toEqual(OTHER);
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).toBeNull();
    expect(await deviceCount(a.tenantId)).toBe(before);

    const ok = await service.claimTerminalGrant(a.gw1, { code: grant.code });
    expect(ok.deviceType).toBe('pos');
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).not.toBeNull();
  });

  it('a gateway of another tenant cannot claim, and gets INVALID_CODE (a live code of another tenant looks like a typo)', async () => {
    const grant = await posGrant(a);
    const beforeA = await deviceCount(a.tenantId);
    const beforeB = await deviceCount(b.tenantId);

    const crossTenant = await refusal(service.claimTerminalGrant(b.gw1, { code: grant.code }));
    expect(crossTenant).toEqual(INVALID);
    // Indistinguishable from a code that never existed.
    expect(crossTenant).toEqual(
      await refusal(service.claimTerminalGrant(b.gw1, { code: 'ZZZZ2222' }))
    );
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).toBeNull();
    expect(await deviceCount(a.tenantId)).toBe(beforeA);
    expect(await deviceCount(b.tenantId)).toBe(beforeB);

    await service.claimTerminalGrant(a.gw1, { code: grant.code });
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).not.toBeNull();
  });

  it('the tenant predicate refuses on its own, when the authority id alone would match', async () => {
    // authority_device_id is a plain foreign key: nothing stops a grant of tenant A from naming
    // tenant B's gateway. Only the tenant predicate separates them here.
    const id = randomUUID();
    // Random per run: the database persists across runs and code_hash is unique.
    const typed = generatePairingCode();
    const hash = crypto.createHash('sha256').update(typed).digest('hex');
    await db.execute(
      sql`insert into device_pairing_codes
            (id, tenant_id, location_id, device_type, code_hash, authority_device_id, expires_at)
          values (${id}, ${a.tenantId}, ${a.loc1}, 'pos', ${hash}, ${b.gw1.id},
                  now() + interval '10 minutes')`
    );
    const before = await deviceCount(b.tenantId);
    expect(await refusal(service.claimTerminalGrant(b.gw1, { code: typed }))).toEqual(INVALID);
    expect((await grantRow(id)).redeemedAt).toBeNull();
    expect(await deviceCount(b.tenantId)).toBe(before);
  });

  it('a claim of an unknown, used or expired code is INVALID_CODE', async () => {
    expect(await refusal(service.claimTerminalGrant(a.gw1, { code: 'ZZZZ2222' }))).toEqual(INVALID);

    const used = await posGrant(a);
    await service.claimTerminalGrant(a.gw1, { code: used.code });
    expect(await refusal(service.claimTerminalGrant(a.gw1, { code: used.code }))).toEqual(INVALID);
    // A used code is not "another restaurant's" code even for a stranger.
    expect(await refusal(service.claimTerminalGrant(b.gw1, { code: used.code }))).toEqual(INVALID);

    const expired = await posGrant(a);
    await db
      .update(schema.devicePairingCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.devicePairingCodes.id, expired.pairingCodeId));
    expect(await refusal(service.claimTerminalGrant(a.gw1, { code: expired.code }))).toEqual(
      INVALID
    );
    expect(await refusal(service.claimTerminalGrant(b.gw1, { code: expired.code }))).toEqual(
      INVALID
    );
  });

  it('a gateway cannot claim a code that was never bound to a gateway', async () => {
    const own = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.loc1,
      deviceType: 'backoffice_terminal',
    });
    const before = await deviceCount(a.tenantId);
    expect(await refusal(service.claimTerminalGrant(a.gw1, { code: own.code }))).toEqual(INVALID);
    expect(await deviceCount(a.tenantId)).toBe(before);
    expect((await grantRow(own.pairingCodeId)).redeemedAt).toBeNull();
  });

  it('a rejected claim leaves no device row, for claimTerminalGrant and for redeemPairingCode', async () => {
    const grant = await posGrant(a);
    const before = await deviceCount(a.tenantId);
    await refusal(service.claimTerminalGrant(a.gw2, { code: grant.code }));
    expect(await deviceCount(a.tenantId)).toBe(before);

    // A gateway code of tenant A, redeemed by an installation that expects tenant B.
    const gwCode = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.loc1,
      deviceType: 'site_gateway',
    });
    const beforeRedeem = await deviceCount(a.tenantId);
    const resp = await refusal(
      service.redeemPairingCode({ code: gwCode.code, name: 'GW', expectedTenantId: b.tenantId })
    );
    expect(resp).toEqual({
      code: 'TENANT_MISMATCH',
      message: 'Ovaj kod je za drugi lokal; gateway ima neposlate račune svog lokala.',
    });
    expect(await deviceCount(a.tenantId)).toBe(beforeRedeem);
  });

  it('expectedTenantId mismatch keeps the gateway code unclaimed', async () => {
    const gwCode = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.loc1,
      deviceType: 'site_gateway',
    });
    await refusal(
      service.redeemPairingCode({ code: gwCode.code, name: 'GW', expectedTenantId: b.tenantId })
    );
    const row = await grantRow(gwCode.pairingCodeId);
    expect(row.redeemedAt).toBeNull();
    expect(row.redeemedDeviceId).toBeNull();

    const redeemed = await service.redeemPairingCode({
      code: gwCode.code,
      name: 'GW',
      expectedTenantId: a.tenantId,
    });
    expect(redeemed.device.tenantId).toBe(a.tenantId);
    expect((await grantRow(gwCode.pairingCodeId)).redeemedAt).not.toBeNull();
  });

  it('the public redeem refuses a grant a gateway issued, exactly like an unknown code', async () => {
    const grant = await posGrant(a);
    const before = await deviceCount(a.tenantId);

    const unknown: any = await service.redeemPairingCode({ code: 'ZZZZ2222', name: 'X' }).then(
      () => null,
      (e) => e
    );
    const bound: any = await service.redeemPairingCode({ code: grant.code, name: 'X' }).then(
      () => null,
      (e) => e
    );
    expect(bound).toBeInstanceOf(BadRequestException);
    expect(bound.getResponse()).toEqual(unknown.getResponse());

    // Nothing was minted and the grant is still the gateway's to claim.
    expect(await deviceCount(a.tenantId)).toBe(before);
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).toBeNull();
    const ok = await service.claimTerminalGrant(a.gw1, { code: grant.code });
    expect(ok.deviceType).toBe('pos');
  });

  it('the public redeem answers a used or expired gateway grant exactly like an unknown code', async () => {
    const unknown = await refusal(service.redeemPairingCode({ code: 'ZZZZ2222', name: 'X' }));

    const used = await posGrant(a);
    await service.claimTerminalGrant(a.gw1, { code: used.code });
    expect(await refusal(service.redeemPairingCode({ code: used.code, name: 'X' }))).toEqual(
      unknown
    );

    const expired = await posGrant(a);
    await db
      .update(schema.devicePairingCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.devicePairingCodes.id, expired.pairingCodeId));
    expect(await refusal(service.redeemPairingCode({ code: expired.code, name: 'X' }))).toEqual(
      unknown
    );
  });

  it('the terminal row has the gateway as parent, the grant station and no credential', async () => {
    const grant = await service.generatePairingCode({
      tenantId: a.tenantId,
      locationId: a.loc1,
      deviceType: 'kds',
      gatewayDeviceId: a.gw1.id,
      kitchenStationId: a.station1,
      displayName: 'Kuhinja 1',
    });
    const result = await service.claimTerminalGrant(a.gw1, {
      code: grant.code,
      name: 'ignored: the grant names the screen',
      platform: 'android',
      appVersion: '1.2.3',
    });

    expect(result).toMatchObject({
      deviceType: 'kds',
      name: 'Kuhinja 1',
      kitchenStationId: a.station1,
      tenantId: a.tenantId,
      locationId: a.loc1,
    });
    expect(result.locatorToken).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(result)).not.toMatch(/credential/i);

    const [row] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.id, result.deviceId));
    expect(row).toMatchObject({
      tenantId: a.tenantId,
      locationId: a.loc1,
      deviceType: 'kds',
      parentDeviceId: a.gw1.id,
      kitchenStationId: a.station1,
      credentialHash: null,
      status: 'active',
      platform: 'android',
      appVersion: '1.2.3',
    });
    // Only the hash of the locator is stored.
    expect(row.locatorHash).toBe(
      crypto.createHash('sha256').update(result.locatorToken).digest('hex')
    );
    expect(row.locatorHash).not.toBe(result.locatorToken);

    const g = await grantRow(grant.pairingCodeId);
    expect(g.redeemedDeviceId).toBe(result.deviceId);
  });

  it('names a terminal from the grant, then the typed name, then a counted default', async () => {
    const t = await makeTenant('Gama');
    const claim = async (name?: string, displayName?: string) => {
      const g = await service.generatePairingCode({
        tenantId: t.tenantId,
        locationId: t.loc1,
        deviceType: 'pos',
        gatewayDeviceId: t.gw1.id,
        displayName,
      });
      return service.claimTerminalGrant(t.gw1, { code: g.code, name });
    };
    expect((await claim('Šank', 'Kasa 7')).name).toBe('Kasa 7');
    expect((await claim('Šank')).name).toBe('Šank');
    expect((await claim()).name).toBe('Kasa 3');
    expect((await claim()).name).toBe('Kasa 4');
  });

  describe('under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    it('two concurrent claims produce exactly one terminal', async () => {
      const grant = await posGrant(a);
      const before = await deviceCount(a.tenantId);
      const settled = await Promise.allSettled([
        service.claimTerminalGrant(a.gw1, { code: grant.code }),
        service.claimTerminalGrant(a.gw1, { code: grant.code }),
      ]);
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      const rejected = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.getResponse()).toEqual(INVALID);

      // One new terminal in the tenant, and it is the one the grant points at, with this parent.
      expect(await deviceCount(a.tenantId)).toBe(before + 1);
      const r: any = await db.execute(
        sql`select count(*)::int as n from devices where parent_device_id = ${a.gw1.id}
              and id = (select redeemed_device_id from device_pairing_codes where id = ${grant.pairingCodeId})`
      );
      expect(r.rows[0].n).toBe(1);
      const total: any = await db.execute(
        sql`select count(*)::int as n from devices d
              join device_pairing_codes c on c.redeemed_device_id = d.id
             where c.id = ${grant.pairingCodeId}`
      );
      expect(total.rows[0].n).toBe(1);
    });
  });
});
