import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { generatePairingCode } from '@pos/contracts';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import type { AuthenticatedGateway } from '../../src/modules/devices/gateway-device-auth.guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The public redeem route against grants issued for a gateway's till or kitchen screen (before
 * those were added by approval only; rows of that kind can still be live for their TTL), and its
 * re-link guard. Real SQL on purpose: every refusal here is a predicate inside the claiming
 * UPDATE, which a hand-rolled fake DB cannot evaluate, so a mocked test would stay green with the
 * predicate deleted.
 */
describe('the public redeem and gateway-bound grants (Postgres)', () => {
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

  /** A till grant bound to gw1, as one was stored while such grants were still issued. */
  async function posGrant(f: Fixture): Promise<{ pairingCodeId: string; code: string }> {
    const pairingCodeId = randomUUID();
    // Random per run: the database persists across runs and code_hash is unique.
    const code = generatePairingCode();
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    await db.execute(
      sql`insert into device_pairing_codes
            (id, tenant_id, location_id, device_type, code_hash, authority_device_id, expires_at)
          values (${pairingCodeId}, ${f.tenantId}, ${f.loc1}, 'pos', ${hash}, ${f.gw1.id},
                  now() + interval '10 minutes')`
    );
    return { pairingCodeId, code };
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

  it('a rejected redeem leaves no device row', async () => {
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

    // Nothing was minted and the grant was not spent.
    expect(await deviceCount(a.tenantId)).toBe(before);
    expect((await grantRow(grant.pairingCodeId)).redeemedAt).toBeNull();
  });

  it('the public redeem answers a used or expired gateway grant exactly like an unknown code', async () => {
    const unknown = await refusal(service.redeemPairingCode({ code: 'ZZZZ2222', name: 'X' }));

    const used = await posGrant(a);
    await db
      .update(schema.devicePairingCodes)
      .set({ redeemedAt: new Date() })
      .where(eq(schema.devicePairingCodes.id, used.pairingCodeId));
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
});
