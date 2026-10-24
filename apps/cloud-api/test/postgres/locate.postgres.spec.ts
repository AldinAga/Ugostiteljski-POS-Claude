import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { generatePairingCode } from '@pos/contracts';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { LocateService } from '../../src/modules/onboarding/locate.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: what locate hides (no code, no answer; another tenant's gateway never
 * resolves; an old announcement is ignored) is a set of predicates, and a hand-rolled fake DB
 * cannot evaluate those, so a mocked test would stay green with the predicate deleted.
 */
describe('locate / announce / where (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let clock: Date;
  let service: LocateService;

  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const minutes = (n: number) => n * 60_000;
  // Fresh addresses per run: the database persists between runs, and an announcement from the
  // previous run is still inside the 10-minute window.
  const RUN = randomUUID().slice(0, 8);
  const ip = (addr: string) => addr + '-' + RUN;

  interface Tenant {
    tenantId: string;
    locationId: string;
    gatewayId: string;
  }

  async function makeTenant(label: string, lanUrls: string[] | null, lastSeenAt: Date | null) {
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
    const gatewayId = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, credential_hash, lan_urls, last_seen_at)
          values (${gatewayId}, ${tenantId}, ${locationId}, 'site_gateway', 'Gateway', ${'c'.repeat(64)},
                  ${lanUrls ? JSON.stringify(lanUrls) : null}::jsonb, ${lastSeenAt})`
    );
    return { tenantId, locationId, gatewayId } as Tenant;
  }

  async function insertCode(
    t: Tenant,
    opts: {
      deviceType?: 'pos' | 'kds' | 'site_gateway';
      authority?: string | null;
      expiresAt?: Date;
      redeemedAt?: Date | null;
      tenantId?: string;
    } = {}
  ): Promise<string> {
    const code = generatePairingCode();
    const deviceType = opts.deviceType ?? 'pos';
    const authority =
      opts.authority === undefined
        ? deviceType === 'site_gateway'
          ? null
          : t.gatewayId
        : opts.authority;
    await db.insert(schema.devicePairingCodes).values({
      tenantId: opts.tenantId ?? t.tenantId,
      locationId: t.locationId,
      deviceType,
      codeHash: sha(code),
      expiresAt: opts.expiresAt ?? new Date(clock.getTime() + minutes(120)),
      redeemedAt: opts.redeemedAt ?? null,
      authorityDeviceId: authority,
    } as any);
    return code;
  }

  async function redeemedAt(code: string): Promise<Date | null> {
    const r: any = await db.execute(
      sql`select redeemed_at from device_pairing_codes where code_hash = ${sha(code)}`
    );
    return r.rows[0].redeemed_at;
  }

  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    clock = new Date();
    service = new LocateService(db as any, () => clock);
    a = await makeTenant('Alfa', ['http://192.168.1.50:3100'], new Date(clock.getTime() - 10_000));
    b = await makeTenant('Beta', ['http://192.168.7.7:3100'], new Date(clock.getTime() - 10_000));
  });

  beforeEach(() => {
    clock = new Date();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('locate does not consume the code', async () => {
    const code = await insertCode(a);
    const res = await service.locate(code, '1.1.1.1');
    expect(res.kind).toBe('terminal');
    expect(await redeemedAt(code)).toBeNull();
    const claimer = new DeviceService(db as any);
    const claimed = await claimer.claimTerminalGrant(
      { id: a.gatewayId, tenantId: a.tenantId, locationId: a.locationId },
      { code }
    );
    expect(claimed.deviceType).toBe('pos');
  });

  it('a terminal code resolves to the gateway first LAN URL with the page and the code', async () => {
    const code = await insertCode(a, { deviceType: 'pos' });
    const kds = await insertCode(a, { deviceType: 'kds' });
    const spaced = code.slice(0, 4).toLowerCase() + ' ' + code.slice(4);
    expect(await service.locate(spaced, '1.1.1.1')).toEqual({
      kind: 'terminal',
      url: `http://192.168.1.50:3100/kasa/#kod=${code}`,
      stale: false,
    });
    expect(await service.locate(kds, '1.1.1.1')).toEqual({
      kind: 'terminal',
      url: `http://192.168.1.50:3100/kuhinja/#kod=${kds}`,
      stale: false,
    });
  });

  it('stale is true once the gateway was last seen more than 2 minutes ago', async () => {
    const code = await insertCode(a);
    clock = new Date(clock.getTime() + minutes(3));
    const res: any = await service.locate(code, '1.1.1.1');
    expect(res.kind).toBe('terminal');
    expect(res.stale).toBe(true);
  });

  it('locate of an expired code is not_found', async () => {
    const code = await insertCode(a, { expiresAt: new Date(clock.getTime() - 1000) });
    expect(await service.locate(code, '1.1.1.1')).toEqual({ kind: 'none', reason: 'not_found' });
  });

  it('unknown, used, expired and malformed codes all get the identical answer', async () => {
    const used = await insertCode(a, { redeemedAt: new Date(clock.getTime() - 1000) });
    const expired = await insertCode(a, { expiresAt: new Date(clock.getTime() - 1000) });
    const answers = await Promise.all(
      [used, expired, generatePairingCode(), 'abc', '', '<script>'].map((c) =>
        service.locate(c, '1.1.1.1')
      )
    );
    for (const answer of answers) {
      expect(answer).toEqual({ kind: 'none', reason: 'not_found' });
    }
  });

  it('a grant whose gateway belongs to another tenant never yields that gateway URL', async () => {
    // Corrupt on purpose: devices.id is a plain FK, so nothing but the tenant predicate stops a
    // tenant A grant from pointing at tenant B's gateway and showing its LAN address.
    const code = await insertCode(a, { authority: b.gatewayId });
    const res = await service.locate(code, '1.1.1.1');
    expect(res).toEqual({ kind: 'none', reason: 'not_found' });
    expect(JSON.stringify(res)).not.toContain('192.168.7.7');
  });

  it('a revoked gateway is reported as not seen, with no address', async () => {
    const t = await makeTenant('Opozvan', ['http://192.168.9.9:3100'], clock);
    await db.execute(sql`update devices set status = 'revoked' where id = ${t.gatewayId}`);
    const code = await insertCode(t);
    expect(await service.locate(code, '1.1.1.1')).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
  });

  it('a gateway that has never reported an address is no_gateway_seen', async () => {
    const t = await makeTenant('Nov', null, null);
    const code = await insertCode(t);
    expect(await service.locate(code, '1.1.1.1')).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
  });

  it('unlinked gateways are visible only from the same public IP', async () => {
    const announceId = randomBytes(12).toString('hex');
    await service.announce(
      { announceId, lanUrls: ['http://192.168.1.60:3100'], hostname: 'pos-box' },
      ip('203.0.113.5')
    );
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    expect(await service.locate(gwCode, ip('198.51.100.9'))).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
    expect(await service.locate(gwCode, ip('203.0.113.5'))).toEqual({
      kind: 'gateway',
      candidates: [{ url: `http://192.168.1.60:3100/#kod=${gwCode}`, hostname: 'pos-box' }],
    });
  });

  it('a caller with no valid code is shown no LAN address even from the announcing IP', async () => {
    const announceId = randomBytes(12).toString('hex');
    await service.announce(
      { announceId, lanUrls: ['http://192.168.1.61:3100'], hostname: 'tajna' },
      ip('203.0.113.77')
    );
    const res = await service.locate(generatePairingCode(), ip('203.0.113.77'));
    expect(res).toEqual({ kind: 'none', reason: 'not_found' });
    expect(JSON.stringify(res)).not.toContain('192.168.1.61');
  });

  it('announcements older than 10 minutes are ignored', async () => {
    const announceId = randomBytes(12).toString('hex');
    await service.announce(
      { announceId, lanUrls: ['http://192.168.1.62:3100'], hostname: 'star' },
      ip('203.0.113.88')
    );
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    clock = new Date(clock.getTime() + minutes(9));
    expect((await service.locate(gwCode, ip('203.0.113.88'))).kind).toBe('gateway');
    clock = new Date(clock.getTime() + minutes(2));
    expect(await service.locate(gwCode, ip('203.0.113.88'))).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
  });

  it('candidates are the newest announcements first and capped at five', async () => {
    const callerIp = ip('203.0.113.111');
    for (let i = 0; i < 6; i++) {
      await service.announce(
        {
          announceId: randomBytes(12).toString('hex'),
          lanUrls: ['http://192.168.2.' + (10 + i) + ':3100'],
          hostname: 'n' + i,
        },
        callerIp
      );
      clock = new Date(clock.getTime() + 1000);
    }
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    const res: any = await service.locate(gwCode, callerIp);
    expect(res.candidates.map((c: any) => c.hostname)).toEqual(['n5', 'n4', 'n3', 'n2', 'n1']);
  });

  it('announce upserts on announce_id and refuses a non-LAN address', async () => {
    const announceId = randomBytes(12).toString('hex');
    await service.announce(
      { announceId, lanUrls: ['http://192.168.1.70:3100'], hostname: 'one' },
      ip('203.0.113.1')
    );
    await service.announce(
      { announceId, lanUrls: ['http://192.168.1.71:3100'], hostname: 'two' },
      ip('203.0.113.2')
    );
    const rows = await db
      .select()
      .from(schema.gatewayAnnouncements)
      .where(eq(schema.gatewayAnnouncements.announceId, announceId));
    expect(rows).toHaveLength(1);
    expect(rows[0].publicIp).toBe(ip('203.0.113.2'));
    expect(rows[0].lanUrls).toEqual(['http://192.168.1.71:3100']);

    await expect(
      service.announce(
        {
          announceId: randomBytes(12).toString('hex'),
          lanUrls: ['http://evil.example.com'],
          hostname: 'x',
        },
        ip('203.0.113.3')
      )
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('where', () => {
    async function makeTerminal(t: Tenant, token: string, status = 'active') {
      await db.execute(
        sql`insert into devices (id, tenant_id, location_id, device_type, name, parent_device_id, locator_hash, status)
            values (${randomUUID()}, ${t.tenantId}, ${t.locationId}, 'pos', 'Kasa', ${t.gatewayId}, ${sha(token)}, ${status}::device_status)`
      );
    }

    it('where returns the latest heartbeat URL', async () => {
      const t = await makeTenant('Dhcp', ['http://192.168.1.80:3100'], clock);
      const token = randomBytes(32).toString('hex');
      await makeTerminal(t, token);
      expect(await service.where(token)).toEqual({ url: 'http://192.168.1.80:3100' });
      // DHCP moved the gateway after pairing; the heartbeat stored the new address.
      await db.execute(
        sql`update devices set lan_urls = ${JSON.stringify(['http://192.168.1.99:3100'])}::jsonb where id = ${t.gatewayId}`
      );
      expect(await service.where(token)).toEqual({ url: 'http://192.168.1.99:3100' });
    });

    it('an unknown token, a revoked terminal and a foreign-tenant parent are all 404', async () => {
      await expect(service.where(randomBytes(32).toString('hex'))).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(service.where('short')).rejects.toBeInstanceOf(NotFoundException);

      const revokedToken = randomBytes(32).toString('hex');
      await makeTerminal(a, revokedToken, 'revoked');
      await expect(service.where(revokedToken)).rejects.toBeInstanceOf(NotFoundException);

      // Terminal of tenant A whose parent column names tenant B's gateway (corrupt on purpose).
      const crossToken = randomBytes(32).toString('hex');
      await db.execute(
        sql`insert into devices (id, tenant_id, location_id, device_type, name, parent_device_id, locator_hash)
            values (${randomUUID()}, ${a.tenantId}, ${a.locationId}, 'pos', 'Kasa', ${b.gatewayId}, ${sha(crossToken)})`
      );
      await expect(service.where(crossToken)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('a gateway with no stored address is 404, not an empty url', async () => {
      const t = await makeTenant('Bez', null, null);
      const token = randomBytes(32).toString('hex');
      await makeTerminal(t, token);
      await expect(service.where(token)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
