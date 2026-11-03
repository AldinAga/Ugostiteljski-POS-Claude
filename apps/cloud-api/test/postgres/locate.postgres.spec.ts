import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { generatePairingCode } from '@pos/contracts';
import * as schema from '../../src/database/schema';
import { fingerprintOf } from '../../src/modules/onboarding/locate.service';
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
  });

  // Tills and kitchen screens are added by approval now; the gateway redeems no code of theirs.
  // A leftover live till or kitchen-screen code is only recognised as one, so the start page can
  // say how a device is added now. Nothing about the gateway (address, staleness) is returned.
  it('a till or kitchen-screen code is recognised, with no gateway address and no code in it', async () => {
    const code = await insertCode(a, { deviceType: 'pos' });
    const kds = await insertCode(a, { deviceType: 'kds' });
    const spaced = code.slice(0, 4).toLowerCase() + ' ' + code.slice(4);
    expect(await service.locate(spaced, '1.1.1.1')).toEqual({ kind: 'terminal' });
    expect(await service.locate(kds, '1.1.1.1')).toEqual({ kind: 'terminal' });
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

  it("a till code never yields any gateway URL, its own or another tenant's", async () => {
    // devices.id is a plain FK, so a tenant A grant can point at tenant B's gateway. Locate no
    // longer looks the gateway up for a till code at all, so no address can leak through it.
    const foreign = await insertCode(a, { authority: b.gatewayId });
    const own = await insertCode(a);
    for (const code of [foreign, own]) {
      const res = await service.locate(code, '1.1.1.1');
      expect(res).toEqual({ kind: 'terminal' });
      expect(JSON.stringify(res)).not.toMatch(/192\.168\./);
    }
  });

  async function announceOne(callerIp: string, hostname: string, url = 'http://192.168.1.60:3100') {
    const announceId = randomBytes(12).toString('hex');
    const res = await service.announce({ announceId, lanUrls: [url], hostname }, callerIp);
    return { announceId, secret: res.secret as string };
  }

  it('unlinked gateways are visible only from the same public IP', async () => {
    const { announceId, secret } = await announceOne(ip('203.0.113.5'), 'pos-box');
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    expect(await service.locate(gwCode, ip('198.51.100.9'))).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
    expect(await service.locate(gwCode, ip('203.0.113.5'))).toEqual({
      kind: 'gateway',
      candidates: [
        {
          url: `http://192.168.1.60:3100/#kod=${gwCode}`,
          hostname: 'pos-box',
          announceId,
          fingerprint: fingerprintOf(sha(secret)),
        },
      ],
    });
  });

  it('the announcement secret is returned once and only its hash is stored', async () => {
    const callerIp = ip('203.0.113.6');
    const { announceId, secret } = await announceOne(callerIp, 'one');
    const [row] = await db
      .select()
      .from(schema.gatewayAnnouncements)
      .where(eq(schema.gatewayAnnouncements.announceId, announceId));
    expect(row.secretHash).toBe(sha(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    // Re-announcing with the secret refreshes the row and issues no new secret.
    const again = await service.announce(
      { announceId, lanUrls: ['http://192.168.1.61:3100'], hostname: 'two', secret },
      callerIp
    );
    expect(again.secret).toBeUndefined();
    // Without it, or with a wrong one, an existing id cannot be taken over or rewritten.
    for (const bad of [undefined, 'f'.repeat(64)]) {
      await expect(
        service.announce(
          { announceId, lanUrls: ['http://192.168.1.99:3100'], hostname: 'x', secret: bad },
          callerIp
        )
      ).rejects.toBeInstanceOf(ConflictException);
    }
    const [after] = await db
      .select()
      .from(schema.gatewayAnnouncements)
      .where(eq(schema.gatewayAnnouncements.announceId, announceId));
    expect(after.lanUrls).toEqual(['http://192.168.1.61:3100']);
    expect(after.hostname).toBe('two');
  });

  describe('claim code on announce', () => {
    const lan = ['http://192.168.1.60:3100'];
    const rowOf = async (announceId: string) => {
      const [row] = await db
        .select()
        .from(schema.gatewayAnnouncements)
        .where(eq(schema.gatewayAnnouncements.announceId, announceId));
      return row;
    };

    it('wantClaimCode mints an 8-char code once and stores only its hash', async () => {
      const callerIp = ip('203.0.113.120');
      const announceId = randomBytes(12).toString('hex');
      const res = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      expect(res.claim?.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
      expect(new Date(res.claim!.expiresAt).getTime()).toBe(clock.getTime() + 15 * 60_000);
      const row = await rowOf(announceId);
      expect(row.claimCodeHash).toBe(sha(res.claim!.code));
      expect(row.claimExpiresAt!.getTime()).toBe(clock.getTime() + 15 * 60_000);
      expect(JSON.stringify(row)).not.toContain(res.claim!.code);
    });

    it('without wantClaimCode there is no claim and the stored hash is kept', async () => {
      const callerIp = ip('203.0.113.121');
      const announceId = randomBytes(12).toString('hex');
      const first = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      const before = await rowOf(announceId);
      const again = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', secret: first.secret },
        callerIp
      );
      expect(again.claim).toBeUndefined();
      const after = await rowOf(announceId);
      expect(after.claimCodeHash).toBe(before.claimCodeHash);
      expect(after.claimExpiresAt!.getTime()).toBe(before.claimExpiresAt!.getTime());
    });

    it('a repeat announce that asks again mints a fresh code and replaces the hash', async () => {
      const callerIp = ip('203.0.113.122');
      const announceId = randomBytes(12).toString('hex');
      const first = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      const second = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', secret: first.secret, wantClaimCode: true },
        callerIp
      );
      expect(second.claim!.code).not.toBe(first.claim!.code);
      expect((await rowOf(announceId)).claimCodeHash).toBe(sha(second.claim!.code));
    });

    it('refuses to mint for a claimed announcement', async () => {
      const callerIp = ip('203.0.113.123');
      const announceId = randomBytes(12).toString('hex');
      const first = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      const hashBefore = (await rowOf(announceId)).claimCodeHash;
      await db
        .update(schema.gatewayAnnouncements)
        .set({ claimedAt: clock, claimedTenantId: a.tenantId, claimedLocationId: a.locationId })
        .where(eq(schema.gatewayAnnouncements.announceId, announceId));
      const again = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', secret: first.secret, wantClaimCode: true },
        callerIp
      );
      expect(again.claim).toBeUndefined();
      expect((await rowOf(announceId)).claimCodeHash).toBe(hashBefore);
    });

    it('sends the remaining TTL with the code, so the gateway never depends on the two clocks agreeing', async () => {
      const callerIp = ip('203.0.113.150');
      const announceId = randomBytes(12).toString('hex');
      const res = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      expect(res.claim!.expiresInMs).toBe(15 * 60_000);
      // Kept for a gateway that still reads it.
      expect(new Date(res.claim!.expiresAt).getTime()).toBe(clock.getTime() + 15 * 60_000);
    });

    it('says the announcement is claimed (but not yet redeemed), with or without asking for a code', async () => {
      const callerIp = ip('203.0.113.151');
      const announceId = randomBytes(12).toString('hex');
      const first = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      // Negative control: unclaimed says nothing about a claim.
      expect(first.claimed).toBeUndefined();
      await db
        .update(schema.gatewayAnnouncements)
        .set({ claimedAt: clock, claimedTenantId: a.tenantId, claimedLocationId: a.locationId })
        .where(eq(schema.gatewayAnnouncements.announceId, announceId));
      const asking = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', secret: first.secret, wantClaimCode: true },
        callerIp
      );
      expect(asking).toMatchObject({ ok: true, claimed: true });
      expect(asking.claim).toBeUndefined();
      const quiet = await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', secret: first.secret },
        callerIp
      );
      expect(quiet.claimed).toBe(true);
    });

    it('a wrong secret gets neither a code nor a rewrite', async () => {
      const callerIp = ip('203.0.113.124');
      const announceId = randomBytes(12).toString('hex');
      await service.announce(
        { announceId, lanUrls: lan, hostname: 'kod', wantClaimCode: true },
        callerIp
      );
      const hashBefore = (await rowOf(announceId)).claimCodeHash;
      await expect(
        service.announce(
          { announceId, lanUrls: lan, hostname: 'x', secret: 'f'.repeat(64), wantClaimCode: true },
          callerIp
        )
      ).rejects.toBeInstanceOf(ConflictException);
      expect((await rowOf(announceId)).claimCodeHash).toBe(hashBefore);
    });
  });

  it('a caller with no valid code is shown no LAN address even from the announcing IP', async () => {
    await announceOne(ip('203.0.113.77'), 'tajna', 'http://192.168.1.61:3100');
    const res = await service.locate(generatePairingCode(), ip('203.0.113.77'));
    expect(res).toEqual({ kind: 'none', reason: 'not_found' });
    expect(JSON.stringify(res)).not.toContain('192.168.1.61');
  });

  it('announcements older than 10 minutes are ignored', async () => {
    await announceOne(ip('203.0.113.88'), 'star', 'http://192.168.1.62:3100');
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    clock = new Date(clock.getTime() + minutes(9));
    expect((await service.locate(gwCode, ip('203.0.113.88'))).kind).toBe('gateway');
    clock = new Date(clock.getTime() + minutes(2));
    expect(await service.locate(gwCode, ip('203.0.113.88'))).toEqual({
      kind: 'none',
      reason: 'no_gateway_seen',
    });
  });

  it('candidates are listed oldest first, so later announcements cannot displace the real one', async () => {
    const callerIp = ip('203.0.113.111');
    for (let i = 0; i < 5; i++) {
      await announceOne(callerIp, 'n' + i, 'http://192.168.2.' + (10 + i) + ':3100');
      clock = new Date(clock.getTime() + 1000);
    }
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    const res: any = await service.locate(gwCode, callerIp);
    expect(res.candidates.map((c: any) => c.hostname)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
  });

  it('refuses a sixth live announcement from one public IP, but not a refresh of an existing one', async () => {
    const callerIp = ip('203.0.113.112');
    const first = await announceOne(callerIp, 'k0');
    for (let i = 1; i < 5; i++) await announceOne(callerIp, 'k' + i);
    await expect(announceOne(callerIp, 'k5')).rejects.toBeInstanceOf(HttpException);
    await expect(announceOne(callerIp, 'k5')).rejects.toMatchObject({ status: 429 });
    // The existing five keep working.
    await expect(
      service.announce(
        {
          announceId: first.announceId,
          lanUrls: ['http://192.168.1.60:3100'],
          hostname: 'k0',
          secret: first.secret,
        },
        callerIp
      )
    ).resolves.toEqual({ ok: true });
    // Once the live ones age out, the IP may announce again.
    clock = new Date(clock.getTime() + minutes(11));
    await expect(announceOne(callerIp, 'k6')).resolves.toBeDefined();
  });

  it('fails closed when the caller address is private or loopback (proxy not trusted)', async () => {
    const gwCode = await insertCode(a, { deviceType: 'site_gateway' });
    for (const bad of ['127.0.0.1', '::1', '::ffff:10.0.0.7', '172.18.0.2', '192.168.1.4', '']) {
      await expect(
        service.announce(
          {
            announceId: randomBytes(12).toString('hex'),
            lanUrls: ['http://192.168.1.60:3100'],
            hostname: 'x',
          },
          bad
        )
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      // Even with an announcement stored under that very address, locate shows nothing.
      await db.insert(schema.gatewayAnnouncements).values({
        announceId: randomBytes(12).toString('hex'),
        publicIp: bad,
        lanUrls: ['http://192.168.1.60:3100'],
        hostname: 'planted',
        lastSeenAt: clock,
        secretHash: sha('x'),
      } as any);
      expect(await service.locate(gwCode, bad)).toEqual({
        kind: 'none',
        reason: 'no_gateway_seen',
      });
    }
  });

  it('announce refuses a non-LAN address', async () => {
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

  describe('binding a gateway link code to the announcement the wizard picked', () => {
    const device = () => new DeviceService(db as any);
    const redeem = (code: string, extra: Record<string, string | undefined> = {}) =>
      device().redeemPairingCode({ code, name: 'GW', ...extra } as any);
    const codeRow = async (code: string) => {
      const [r] = await db
        .select()
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.codeHash, sha(code)));
      return r;
    };

    // locate is what records the address; terminals and expired codes are never marked by it, so
    // those rows are marked directly to prove select refuses them on their own.
    const markLocated = (code: string, fromIp: string) =>
      db.execute(
        sql`update device_pairing_codes set located_at = now(), located_ip = ${fromIp}
            where code_hash = ${sha(code)}`
      );

    it('the right id and secret redeem; a wrong secret or another announcement does not', async () => {
      const callerIp = ip('203.0.113.120');
      const real = await announceOne(callerIp, 'pravi');
      const fake = await announceOne(callerIp, 'lazni');
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      await service.locate(code, callerIp);
      await service.selectCandidate(code, real.announceId, a.tenantId);
      expect((await codeRow(code)).locatedAnnounceId).toBe(real.announceId);

      // The impostor holds a valid announcement of its own and has heard the code.
      for (const attempt of [
        {},
        { announceId: real.announceId },
        { announceId: real.announceId, announceSecret: 'f'.repeat(64) },
        { announceId: real.announceId, announceSecret: fake.secret },
        { announceId: fake.announceId, announceSecret: fake.secret },
      ]) {
        await expect(redeem(code, attempt)).rejects.toBeInstanceOf(BadRequestException);
        expect((await codeRow(code)).redeemedAt).toBeNull();
      }
      // Picked for another gateway is a verdict, not a wait: the setup page must not retry it.
      await expect(
        redeem(code, { announceId: fake.announceId, announceSecret: fake.secret })
      ).rejects.toMatchObject({ response: { code: 'GATEWAY_MISMATCH', kind: 'OTHER_GATEWAY' } });

      const ok: any = await redeem(code, {
        announceId: real.announceId,
        announceSecret: real.secret,
      });
      expect(ok.device.deviceType).toBe('site_gateway');
      expect((await codeRow(code)).redeemedAt).not.toBeNull();
      // The announcement is spent with the code.
      const left = await db
        .select()
        .from(schema.gatewayAnnouncements)
        .where(eq(schema.gatewayAnnouncements.announceId, real.announceId));
      expect(left).toHaveLength(0);
    });

    it('a code never located through an announcement redeems as before', async () => {
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      const ok: any = await redeem(code);
      expect(ok.device.deviceType).toBe('site_gateway');
    });

    it("the redeem names the restaurant and location of its own tenant, never another tenant's", async () => {
      const own: any = await redeem(await insertCode(a, { deviceType: 'site_gateway' }));
      expect(own.restaurantName).toBe('Alfa');
      expect(own.locationName).toBe('Alfa');

      // A code of tenant A that points at tenant B's location: the location read is filtered on
      // the tenant, so B's name does not leak.
      const crossed: any = await redeem(
        await insertCode(b, { deviceType: 'site_gateway', tenantId: a.tenantId })
      );
      expect(crossed.restaurantName).toBe('Alfa');
      expect(crossed.locationName).toBeNull();
    });

    it('select only works for a live announcement on the located address and a live located gateway link code', async () => {
      const locatedFrom = ip('203.0.113.121');
      const mine = await announceOne(locatedFrom, 'm');
      const thirdParty = await announceOne(ip('198.51.100.20'), 'tudj');
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      // Never located: nothing to pick from.
      await expect(
        service.selectCandidate(code, mine.announceId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      await service.locate(code, locatedFrom);

      // An announcement on a third address is refused, as is an unknown id.
      await expect(
        service.selectCandidate(code, thirdParty.announceId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.selectCandidate(code, randomBytes(12).toString('hex'), a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      const expired = await insertCode(a, {
        deviceType: 'site_gateway',
        expiresAt: new Date(clock.getTime() - 1000),
      });
      await markLocated(expired, locatedFrom);
      await expect(
        service.selectCandidate(expired, mine.announceId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      const terminal = await insertCode(a, { deviceType: 'pos' });
      await markLocated(terminal, locatedFrom);
      await expect(
        service.selectCandidate(terminal, mine.announceId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      expect((await codeRow(code)).locatedAnnounceId).toBeNull();
    });

    it("select refuses another tenant's session and the first pick is final", async () => {
      const callerIp = ip('203.0.113.122');
      const one = await announceOne(callerIp, 'jedan');
      const two = await announceOne(callerIp, 'dva');
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      await service.locate(code, callerIp);
      await expect(
        service.selectCandidate(code, one.announceId, b.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      expect((await codeRow(code)).locatedAnnounceId).toBeNull();

      await service.selectCandidate(code, one.announceId, a.tenantId);
      await expect(
        service.selectCandidate(code, two.announceId, a.tenantId)
      ).rejects.toBeInstanceOf(ConflictException);
      expect((await codeRow(code)).locatedAnnounceId).toBe(one.announceId);
    });

    describe('the owner is not on the restaurant network', () => {
      it("a code located from IP X lists X's announcements to an owner calling from IP Y", async () => {
        const x = ip('203.0.113.130');
        const onX = await announceOne(x, 'na-x');
        const onZ = await announceOne(ip('203.0.113.131'), 'na-z');
        const code = await insertCode(a, { deviceType: 'site_gateway' });

        // Before the device at the restaurant (IP X) asks, there is nothing to show.
        await expect(service.candidatesForCode(code, a.tenantId)).resolves.toEqual({
          located: false,
          picked: null,
          candidates: [],
        });

        await service.locate(code, x);
        expect((await codeRow(code)).locatedIp).toBe(x);
        // The owner's own address never enters the call: candidatesForCode has no caller IP.
        const seen = await service.candidatesForCode(code, a.tenantId);
        expect(seen.located).toBe(true);
        expect(seen.picked).toBeNull();
        expect(seen.candidates.map((c) => c.announceId)).toEqual([onX.announceId]);
        expect(seen.candidates[0].fingerprint).toBe(fingerprintOf(sha(onX.secret)));
        expect(seen.candidates.map((c) => c.announceId)).not.toContain(onZ.announceId);
      });

      it('select from IP Y picks an announcement on X, and a third IP announcement is refused', async () => {
        const x = ip('203.0.113.132');
        const onX = await announceOne(x, 'na-x');
        const onZ = await announceOne(ip('203.0.113.133'), 'na-z');
        const code = await insertCode(a, { deviceType: 'site_gateway' });
        await service.locate(code, x);

        await expect(
          service.selectCandidate(code, onZ.announceId, a.tenantId)
        ).rejects.toBeInstanceOf(NotFoundException);
        expect((await codeRow(code)).locatedAnnounceId).toBeNull();

        await service.selectCandidate(code, onX.announceId, a.tenantId);
        expect((await codeRow(code)).locatedAnnounceId).toBe(onX.announceId);
        const after = await service.candidatesForCode(code, a.tenantId);
        expect(after.picked).toBe(onX.announceId);
      });

      it('a claimed announcement is no longer offered by locate, candidates or select', async () => {
        const x = ip('203.0.113.135');
        const free = await announceOne(x, 'slobodan');
        // Otherwise fully eligible: fresh, has a secret, same public IP. Only claimed_at differs.
        const taken = await announceOne(x, 'zauzet');
        await db
          .update(schema.gatewayAnnouncements)
          .set({ claimedAt: clock, claimedTenantId: b.tenantId, claimedLocationId: b.locationId })
          .where(eq(schema.gatewayAnnouncements.announceId, taken.announceId));
        const code = await insertCode(a, { deviceType: 'site_gateway' });

        const located = await service.locate(code, x);
        expect(located.kind).toBe('gateway');
        expect(
          (located as { candidates: { announceId: string }[] }).candidates.map((c) => c.announceId)
        ).toEqual([free.announceId]);

        const listed = await service.candidatesForCode(code, a.tenantId);
        expect(listed.candidates.map((c) => c.announceId)).toEqual([free.announceId]);

        await expect(
          service.selectCandidate(code, taken.announceId, a.tenantId)
        ).rejects.toBeInstanceOf(NotFoundException);
        expect((await codeRow(code)).locatedAnnounceId).toBeNull();
        // Positive control: the unclaimed one on the same address is still selectable.
        await service.selectCandidate(code, free.announceId, a.tenantId);
        expect((await codeRow(code)).locatedAnnounceId).toBe(free.announceId);
      });

      it("a candidates read for another tenant's, an unknown, an expired or a terminal code is the same empty answer", async () => {
        const x = ip('203.0.113.134');
        await announceOne(x, 'na-x');
        const code = await insertCode(a, { deviceType: 'site_gateway' });
        await service.locate(code, x);
        const empty = { located: false, picked: null, candidates: [] };

        // Positive control: the owner does see it.
        expect((await service.candidatesForCode(code, a.tenantId)).candidates).toHaveLength(1);
        await expect(service.candidatesForCode(code, b.tenantId)).resolves.toEqual(empty);
        await expect(service.candidatesForCode(generatePairingCode(), a.tenantId)).resolves.toEqual(
          empty
        );
        const expired = await insertCode(a, {
          deviceType: 'site_gateway',
          expiresAt: new Date(clock.getTime() - 1000),
        });
        await markLocated(expired, x);
        await expect(service.candidatesForCode(expired, a.tenantId)).resolves.toEqual(empty);
        const terminal = await insertCode(a, { deviceType: 'pos' });
        await markLocated(terminal, x);
        await expect(service.candidatesForCode(terminal, a.tenantId)).resolves.toEqual(empty);
      });
    });

    it('a code locate offered to a browser cannot be redeemed without a recorded pick', async () => {
      const callerIp = ip('203.0.113.123');
      const real = await announceOne(callerIp, 'pravi');
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      expect((await codeRow(code)).locatedAt).toBeNull();
      expect((await service.locate(code, callerIp)).kind).toBe('gateway');
      expect((await codeRow(code)).locatedAt).not.toBeNull();
      expect((await codeRow(code)).redeemedAt).toBeNull();

      // Even the gateway holding a perfectly valid secret is refused until a pick is recorded.
      await expect(
        redeem(code, { announceId: real.announceId, announceSecret: real.secret })
      ).rejects.toMatchObject({ response: { code: 'GATEWAY_MISMATCH', kind: 'NOT_PICKED' } });
      // The gateway's setup page waits on this kind: the owner simply has not picked it yet.
      await expect(redeem(code)).rejects.toMatchObject({
        response: { code: 'GATEWAY_MISMATCH', kind: 'NOT_PICKED' },
      });
      expect((await codeRow(code)).redeemedAt).toBeNull();

      await service.selectCandidate(code, real.announceId, a.tenantId);
      await expect(
        redeem(code, { announceId: real.announceId, announceSecret: real.secret })
      ).resolves.toBeDefined();
    });

    it('the first locate wins: a second locate from another public IP leaves located_ip unchanged', async () => {
      const first = ip('203.0.113.140');
      const second = ip('203.0.113.141');
      await announceOne(first, 'prvi');
      await announceOne(second, 'drugi');
      const code = await insertCode(a, { deviceType: 'site_gateway' });
      expect((await service.locate(code, first)).kind).toBe('gateway');
      expect((await service.locate(code, second)).kind).toBe('gateway');
      expect((await codeRow(code)).locatedIp).toBe(first);
    });

    it('locate marks only gateway link codes it actually offered announcements for', async () => {
      const terminal = await insertCode(a, { deviceType: 'pos' });
      await service.locate(terminal, ip('203.0.113.124'));
      expect((await codeRow(terminal)).locatedAt).toBeNull();
      const lonely = await insertCode(a, { deviceType: 'site_gateway' });
      expect((await service.locate(lonely, ip('203.0.113.125'))).kind).toBe('none');
      expect((await codeRow(lonely)).locatedAt).toBeNull();
    });
  });

  it('an announcement from before migration 0042 (no secret) cannot be re-announced under the same id', async () => {
    const announceId = randomBytes(12).toString('hex');
    const callerIp = ip('203.0.113.126');
    await db.insert(schema.gatewayAnnouncements).values({
      announceId,
      publicIp: callerIp,
      lanUrls: ['http://192.168.1.60:3100'],
      hostname: 'stari',
      lastSeenAt: clock,
    } as any);
    for (const secret of [undefined, 'f'.repeat(64)]) {
      await expect(
        service.announce(
          { announceId, lanUrls: ['http://192.168.1.60:3100'], hostname: 'x', secret },
          callerIp
        )
      ).rejects.toBeInstanceOf(ConflictException);
    }
    // The gateway's way out is a new announce id, which is issued a secret.
    await expect(announceOne(callerIp, 'novi')).resolves.toMatchObject({
      secret: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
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
