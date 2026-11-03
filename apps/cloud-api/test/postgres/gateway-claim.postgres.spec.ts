import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { GatewayClaimService } from '../../src/modules/devices/gateway-claim.service';
import { LocateService } from '../../src/modules/onboarding/locate.service';
import { closePostgresTestDb, getPostgresTestDb, isPgliteTier } from './db';

/**
 * Real SQL on purpose: every refusal of a claim (expired, unknown, already claimed, a location of
 * another tenant) and the "exactly one binds" guarantee are predicates inside one conditional
 * UPDATE. A hand-rolled fake DB does not evaluate those, so a mocked test would stay green with
 * the predicate deleted.
 */
describe('gateway claim and status (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let devices: DeviceService;
  let claims: GatewayClaimService;
  let locate: LocateService;
  const audit = { log: jest.fn().mockResolvedValue(undefined) };

  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const MISS = 'Kod nije ispravan ili je istekao.';
  // The database persists between runs; fresh public addresses keep announce's per-IP cap clear.
  const RUN = randomUUID().slice(0, 8);

  interface Tenant {
    tenantId: string;
    locationId: string;
    employeeId: string;
  }

  async function makeTenant(label: string): Promise<Tenant> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, ${label}, '{}'::jsonb, true) returning id`
    );
    const locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locationId}, ${tenantId}, ${le.rows[0].id}, ${label}, 'L1')`
    );
    return { tenantId, locationId, employeeId: randomUUID() };
  }

  /** An unlinked gateway announces and asks for a claim code. */
  async function announce(hostname = 'kasa-box') {
    const announceId = randomBytes(12).toString('hex');
    const res = await locate.announce(
      {
        announceId,
        lanUrls: ['http://192.168.1.60:3100'],
        hostname,
        wantClaimCode: true,
      },
      `203.0.113.${1 + Math.floor(Math.random() * 200)}-${RUN}-${announceId}`
    );
    return { announceId, secret: res.secret as string, code: res.claim!.code };
  }

  async function row(announceId: string) {
    const [r] = await db
      .select()
      .from(schema.gatewayAnnouncements)
      .where(eq(schema.gatewayAnnouncements.announceId, announceId));
    return r;
  }

  async function expectMiss(p: Promise<unknown>) {
    const err: any = await p.then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe(MISS);
  }

  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    devices = new DeviceService(db as any);
    claims = new GatewayClaimService(db as any, devices, audit as any);
    locate = new LocateService(db as any);
    a = await makeTenant('Alfa');
    b = await makeTenant('Beta');
  });

  beforeEach(() => audit.log.mockClear());

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('claim binds a live code to the tenant and location', async () => {
    const g = await announce('pos-box');
    const res = await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    expect(res).toEqual({ hostname: 'pos-box', lanUrls: ['http://192.168.1.60:3100'] });
    const r = await row(g.announceId);
    expect(r.claimedTenantId).toBe(a.tenantId);
    expect(r.claimedLocationId).toBe(a.locationId);
    expect(r.claimedBy).toBe(a.employeeId);
    expect(r.claimedAt).toBeInstanceOf(Date);
  });

  it('claim names the user in the audit trail and never records the code', async () => {
    const g = await announce();
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    expect(audit.log).toHaveBeenCalledTimes(1);
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toMatchObject({
      tenantId: a.tenantId,
      actorId: a.employeeId,
      locationId: a.locationId,
    });
    expect(JSON.stringify(entry)).not.toContain(g.code);
  });

  it('claim accepts lowercase and separators', async () => {
    const g = await announce();
    const typed = (g.code.slice(0, 4) + ' - ' + g.code.slice(4)).toLowerCase();
    await claims.claim(a.tenantId, a.employeeId, typed, a.locationId);
    expect((await row(g.announceId)).claimedTenantId).toBe(a.tenantId);
  });

  it('an expired code is refused with the shared message and binds nothing', async () => {
    const g = await announce();
    await db
      .update(schema.gatewayAnnouncements)
      .set({ claimExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.gatewayAnnouncements.announceId, g.announceId));
    await expectMiss(claims.claim(a.tenantId, a.employeeId, g.code, a.locationId));
    expect((await row(g.announceId)).claimedAt).toBeNull();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('an unknown or malformed code is refused with the shared message', async () => {
    for (const bad of ['ABCDEFGH', 'x', '', '<script>']) {
      await expectMiss(claims.claim(a.tenantId, a.employeeId, bad, a.locationId));
    }
  });

  it('an already claimed code is refused and the first binding stays', async () => {
    const g = await announce();
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    await expectMiss(claims.claim(b.tenantId, b.employeeId, g.code, b.locationId));
    expect((await row(g.announceId)).claimedTenantId).toBe(a.tenantId);
  });

  it('a location of another tenant is refused with the shared message and keeps the code usable', async () => {
    const g = await announce();
    await expectMiss(claims.claim(a.tenantId, a.employeeId, g.code, b.locationId));
    expect((await row(g.announceId)).claimedAt).toBeNull();
    // The refusal did not burn the code: the right owner can still use it.
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    expect((await row(g.announceId)).claimedLocationId).toBe(a.locationId);
  });

  it('a row without a secret hash (pre-0042) can never be claimed', async () => {
    const g = await announce();
    await db
      .update(schema.gatewayAnnouncements)
      .set({ secretHash: null })
      .where(eq(schema.gatewayAnnouncements.announceId, g.announceId));
    await expectMiss(claims.claim(a.tenantId, a.employeeId, g.code, a.locationId));
  });

  it('one code claimed twice in a row: exactly one succeeds', async () => {
    const g = await announce();
    const first = await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    expect(first.hostname).toBeTruthy();
    await expectMiss(claims.claim(b.tenantId, b.employeeId, g.code, b.locationId));
  });

  // Needs a real server: PGlite cannot contend (see concurrency-guard.ts), so it is skipped there
  // rather than throwing, and the sequential proof above carries the guarantee on the local tier.
  const itReal = isPgliteTier() ? it.skip : it;
  itReal('two tenants claiming one code at the same instant: exactly one binds', async () => {
    const g = await announce();
    const results = await Promise.allSettled([
      claims.claim(a.tenantId, a.employeeId, g.code, a.locationId),
      claims.claim(b.tenantId, b.employeeId, g.code, b.locationId),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(NotFoundException);
    const r = await row(g.announceId);
    expect([a.tenantId, b.tenantId]).toContain(r.claimedTenantId);
  });

  it('status with a wrong secret, an unknown id or an unclaimed announcement is { claimed: false }', async () => {
    const g = await announce();
    expect(await claims.status(g.announceId, g.secret)).toEqual({ claimed: false });
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    expect(await claims.status(g.announceId, 'wrong-secret')).toEqual({ claimed: false });
    expect(await claims.status('nonexistent', g.secret)).toEqual({ claimed: false });
  });

  async function codesFor(announceId: string) {
    return db
      .select()
      .from(schema.devicePairingCodes)
      .where(eq(schema.devicePairingCodes.locatedAnnounceId, announceId));
  }

  it('status of a claimed announcement mints a site_gateway code bound to it, every call', async () => {
    const g = await announce();
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    const s1: any = await claims.status(g.announceId, g.secret);
    const s2: any = await claims.status(g.announceId, g.secret);
    expect(s1.claimed).toBe(true);
    expect(s2.claimed).toBe(true);
    expect(s1.code).not.toBe(s2.code);
    const rows = await codesFor(g.announceId);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.deviceType).toBe('site_gateway');
      expect(r.tenantId).toBe(a.tenantId);
      expect(r.locationId).toBe(a.locationId);
      expect(r.redeemedAt).toBeNull();
    }
    // Only hashes are stored.
    expect(rows.map((r) => r.codeHash).sort()).toEqual([sha(s1.code), sha(s2.code)].sort());
  });

  it('the minted code redeems with its announcement, fails with another, and only one device appears', async () => {
    const g = await announce();
    const other = await announce();
    await claims.claim(a.tenantId, a.employeeId, g.code, a.locationId);
    const s1: any = await claims.status(g.announceId, g.secret);
    const s2: any = await claims.status(g.announceId, g.secret);

    // Without the announcement, and with somebody else's, the bound code is refused.
    await expect(devices.redeemPairingCode({ code: s1.code, name: 'GW' })).rejects.toBeDefined();
    await expect(
      devices.redeemPairingCode({
        code: s1.code,
        name: 'GW',
        announceId: other.announceId,
        announceSecret: other.secret,
      })
    ).rejects.toBeDefined();

    const countDevices = async () => {
      const r: any = await db.execute(
        sql`select count(*)::int as n from devices where tenant_id = ${a.tenantId} and device_type = 'site_gateway'`
      );
      return r.rows[0].n as number;
    };
    const before = await countDevices();

    const paired = await devices.redeemPairingCode({
      code: s1.code,
      name: 'GW',
      announceId: g.announceId,
      announceSecret: g.secret,
    });
    expect(paired.device.tenantId).toBe(a.tenantId);
    expect(paired.device.locationId).toBe(a.locationId);
    expect(await countDevices()).toBe(before + 1);

    // The announcement is gone after linking, so the second, still-live code cannot make a
    // second gateway and status no longer mints anything.
    await expect(
      devices.redeemPairingCode({
        code: s2.code,
        name: 'GW again',
        announceId: g.announceId,
        announceSecret: g.secret,
      })
    ).rejects.toBeDefined();
    expect(await countDevices()).toBe(before + 1);
    expect(await claims.status(g.announceId, g.secret)).toEqual({ claimed: false });
    const [stillThere] = await db
      .select()
      .from(schema.gatewayAnnouncements)
      .where(and(eq(schema.gatewayAnnouncements.announceId, g.announceId)));
    expect(stillThere).toBeUndefined();
  });

  async function insertEmployee(t: Tenant): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name) values (${id}, ${t.tenantId}, 'Vlasnik')`
    );
    return id;
  }

  it('the minted code names the employee who claimed it', async () => {
    const owner = await insertEmployee(a);
    const g = await announce();
    await claims.claim(a.tenantId, owner, g.code, a.locationId);
    await claims.status(g.announceId, g.secret);
    const [minted] = await codesFor(g.announceId);
    expect(minted.createdByEmployeeId).toBe(owner);
  });

  it('a claimer who is not an employee of the claiming tenant still gets a code, unnamed', async () => {
    // claimed_by is free text; the pairing code column is a foreign key. A dangling value (or an
    // employee of another tenant) must not make the mint fail and strand the gateway.
    const foreign = await insertEmployee(b);
    for (const claimer of [a.employeeId, foreign]) {
      const g = await announce();
      await claims.claim(a.tenantId, claimer, g.code, a.locationId);
      const s: any = await claims.status(g.announceId, g.secret);
      expect(s.claimed).toBe(true);
      const [minted] = await codesFor(g.announceId);
      expect(minted.createdByEmployeeId).toBeNull();
    }
  });
});

/**
 * POST /devices/pairing-codes and /pairing-codes/redeem answer with a plain code and a plain
 * credential, so the global interceptor is skipped on them (device.controller.ts) and the service
 * writes the trail itself. These read the stored rows back: the entry must exist and must not
 * carry the code, the credential or either hash.
 */
describe('pairing-code audit entries carry no secret (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let devices: DeviceService;
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  let tenantId: string;
  let locationId: string;
  let employeeId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    devices = new DeviceService(db as any);
    tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Audit', ${'audit-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Audit', '{}'::jsonb, true) returning id`
    );
    locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locationId}, ${tenantId}, ${le.rows[0].id}, 'Audit', 'L1')`
    );
    employeeId = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name) values (${employeeId}, ${tenantId}, 'Vlasnik')`
    );
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function entries(action: string, resourceId: string) {
    return db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.tenantId, tenantId),
          eq(schema.auditLogs.action, action),
          eq(schema.auditLogs.resourceId, resourceId)
        )
      );
  }

  it('minting a pairing code is audited with ids, type, location and expiry, never the code', async () => {
    const minted = await devices.generatePairingCode(
      { tenantId, locationId, deviceType: 'site_gateway' },
      employeeId
    );
    const rows = await entries('device.pairing_code.create', minted.pairingCodeId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'employee',
      actorId: employeeId,
      resourceType: 'device_pairing_code',
      locationId,
    });
    expect(rows[0].metadata).toMatchObject({ deviceType: 'site_gateway' });
    const stored = JSON.stringify(rows[0]);
    expect(stored).not.toContain(minted.code);
    expect(stored).not.toContain(minted.displayCode);
    expect(stored).not.toContain(sha(minted.code));
  });

  it('redeeming is audited with the new device id, never the credential', async () => {
    const minted = await devices.generatePairingCode(
      { tenantId, locationId, deviceType: 'site_gateway' },
      employeeId
    );
    const paired = await devices.redeemPairingCode({ code: minted.code, name: 'GW' } as any);
    const rows = await entries('device.pairing_code.redeem', paired.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'device',
      actorId: paired.deviceId,
      resourceType: 'device',
      locationId,
    });
    const stored = JSON.stringify(rows[0]);
    expect(stored).not.toContain(paired.credential);
    expect(stored).not.toContain(sha(paired.credential));
    expect(stored).not.toContain(minted.code);
    expect(stored).not.toContain(sha(minted.code));
  });

  it('a lost redeem writes no audit entry (it rolls back with the device)', async () => {
    const minted = await devices.generatePairingCode(
      { tenantId, locationId, deviceType: 'site_gateway' },
      employeeId
    );
    await devices.redeemPairingCode({ code: minted.code, name: 'GW' } as any);
    const before: any = await db.execute(
      sql`select count(*)::int as n from audit_logs where tenant_id = ${tenantId} and action = 'device.pairing_code.redeem'`
    );
    await expect(
      devices.redeemPairingCode({ code: minted.code, name: 'GW again' } as any)
    ).rejects.toBeDefined();
    const after: any = await db.execute(
      sql`select count(*)::int as n from audit_logs where tenant_id = ${tenantId} and action = 'device.pairing_code.redeem'`
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('a code minted for a claimed gateway is not audited again (gateway.claim already is)', async () => {
    const minted = await devices.generatePairingCode(
      { tenantId, locationId, deviceType: 'site_gateway' },
      employeeId,
      { locatedAnnounceId: 'claimed-' + randomUUID() }
    );
    expect(await entries('device.pairing_code.create', minted.pairingCodeId)).toHaveLength(0);
  });
});
