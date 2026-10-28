import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { generatePairingCode, normalizeCode } from '@pos/contracts';
import { DeviceService } from '../../src/modules/devices/device.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: every rule below is a WHERE clause (this gateway's children only, a report
 * that did not advance changes nothing, a grant bound to this gateway) and a hand-rolled fake DB
 * cannot evaluate those, so a mocked test would stay green with the predicate deleted.
 */
describe('gateway heartbeat in both directions (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const minutes = (n: number) => n * 60_000;

  interface Gateway {
    tenantId: string;
    id: string;
    credential: string;
  }

  async function makeTenant(label = 'hb'): Promise<string> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    return tenantId;
  }

  async function makeGateway(tenantId?: string): Promise<Gateway> {
    const t = tenantId ?? (await makeTenant());
    const id = randomUUID();
    const credential = randomBytes(16).toString('hex');
    await db.execute(
      sql`insert into devices (id, tenant_id, device_type, name, credential_hash)
          values (${id}, ${t}, 'site_gateway', 'Gateway', ${sha(credential)})`
    );
    return { tenantId: t, id, credential };
  }

  async function makeGrant(
    gw: Gateway,
    opts: { expiresAt?: Date; redeemedAt?: Date | null; authority?: string | null } = {}
  ): Promise<string> {
    const code = generatePairingCode();
    await db.execute(
      sql`insert into device_pairing_codes
            (tenant_id, device_type, code_hash, expires_at, redeemed_at, authority_device_id)
          values (${gw.tenantId}, 'pos', ${sha(normalizeCode(code))},
                  ${opts.expiresAt ?? new Date(Date.now() + minutes(30))},
                  ${opts.redeemedAt ?? null},
                  ${opts.authority === undefined ? gw.id : opts.authority})`
    );
    return code;
  }

  /**
   * A terminal of this gateway together with the till code it was claimed with, as such a pair was
   * stored while codes existed: redeemed_at on the cloud's clock (now()), the device row a child of
   * the gateway with no credential. The claim route is gone, so the pair is written directly; the
   * heartbeat still reads rows like these, and the predicates below are what is under test.
   */
  async function claimTerminal(gw: Gateway): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, device_type, name, parent_device_id, status)
          values (${id}, ${gw.tenantId}, 'pos', 'Kasa', ${gw.id}, 'active')`
    );
    await db.execute(
      sql`insert into device_pairing_codes
            (tenant_id, device_type, code_hash, expires_at, redeemed_at, redeemed_device_id,
             authority_device_id)
          values (${gw.tenantId}, 'pos', ${sha(normalizeCode(generatePairingCode()))},
                  now() + interval '30 minutes', now(), ${id}, ${gw.id})`
    );
    return id;
  }

  /**
   * A terminal the owner approved through this gateway, as approveTerminalRequest leaves it: the
   * device a credential-less child of the gateway, and the request 'approved' with decided_at on
   * the cloud's clock (now()) and terminal_device_id pointing at it.
   */
  async function approvedTerminal(gw: Gateway): Promise<string> {
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${gw.tenantId}, 'LE', '{}'::jsonb, false) returning id`
    );
    const locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locationId}, ${gw.tenantId}, ${le.rows[0].id}, 'Lokal', ${'L' + locationId.slice(0, 6)})`
    );
    const id = randomUUID();
    await db.execute(
      sql`insert into devices (id, tenant_id, location_id, device_type, name, parent_device_id, status)
          values (${id}, ${gw.tenantId}, ${locationId}, 'pos', 'Kasa', ${gw.id}, 'active')`
    );
    await db.execute(
      sql`insert into terminal_pairing_requests
            (tenant_id, location_id, gateway_device_id, local_request_id, device_type,
             suggested_name, verification_code, status, terminal_device_id, decided_at, expires_at)
          values (${gw.tenantId}, ${locationId}, ${gw.id}, ${randomUUID()}, 'pos', 'Kasa', '482173',
                  'approved', ${id}, now(), now() + interval '10 minutes')`
    );
    return id;
  }

  async function device(id: string): Promise<any> {
    const res: any = await db.execute(sql`select * from devices where id = ${id}`);
    return res.rows[0];
  }

  async function step(tenantId: string): Promise<any> {
    const res: any = await db.execute(
      sql`select status, result_ref from onboarding_steps where tenant_id = ${tenantId} and step_key = 'connect'`
    );
    return res.rows[0];
  }

  const beat = (gw: Gateway, extra: Record<string, unknown> = {}) =>
    service.heartbeat(gw.id, { credential: gw.credential, ...extra } as any);

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeviceService(db as any, null, new OnboardingService(db as any));
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('cadence', () => {
    // The 5-second cadence existed so a till code typed at a terminal was claimed at once. Till
    // codes are retired (pairing requests ride the relay's own poll), so a leftover open grant
    // must not speed a gateway up any more.
    it('reports 45 seconds, even while a leftover till grant bound to this gateway is open', async () => {
      const gw = await makeGateway();
      expect((await beat(gw)).nextHeartbeatSec).toBe(45);

      await makeGrant(gw);
      expect((await beat(gw)).nextHeartbeatSec).toBe(45);
    });
  });

  describe('terminal reports', () => {
    it('a terminal id of another gateway is not updated', async () => {
      const g1 = await makeGateway();
      const g2 = await makeGateway(g1.tenantId);
      const childOfG2 = await claimTerminal(g2);
      const before = await device(childOfG2);

      await beat(g1, { terminals: [{ id: childOfG2, lastSeenAt: new Date().toISOString() }] });

      const after = await device(childOfG2);
      expect(after.last_seen_at).toEqual(before.last_seen_at);
      expect(after.gateway_seen_at).toBeNull();
    });

    it('a terminal of another tenant is not updated either', async () => {
      const g1 = await makeGateway();
      const g2 = await makeGateway();
      const foreign = await claimTerminal(g2);

      await beat(g1, { terminals: [{ id: foreign, lastSeenAt: new Date().toISOString() }] });

      expect((await device(foreign)).gateway_seen_at).toBeNull();
    });

    it('a revoked child and a same-parent child of another tenant are not marked seen, an active own child is', async () => {
      const gw = await makeGateway();
      const own = await claimTerminal(gw);
      const revoked = await claimTerminal(gw);
      await db.execute(
        sql`update devices set status = 'revoked', revoked_at = now() where id = ${revoked}`
      );
      // The foreign keys are plain, so a row can name this gateway as parent and belong to
      // another tenant; only the tenant predicate keeps it out.
      const strangerTenant = await makeTenant('stranger');
      const foreignChild = randomUUID();
      await db.execute(
        sql`insert into devices (id, tenant_id, device_type, name, parent_device_id)
            values (${foreignChild}, ${strangerTenant}, 'pos', 'Tuđa kasa', ${gw.id})`
      );
      const before = { revoked: await device(revoked), foreign: await device(foreignChild) };
      const reportedAt = new Date().toISOString();

      await beat(gw, {
        terminals: [
          { id: own, lastSeenAt: reportedAt },
          { id: revoked, lastSeenAt: reportedAt },
          { id: foreignChild, lastSeenAt: reportedAt },
        ],
      });

      // Control: the same report did advance a legitimate child, so the two refusals below are
      // the predicates at work and not a report that could never apply.
      expect((await device(own)).gateway_seen_at).not.toBeNull();
      const revokedAfter = await device(revoked);
      expect(revokedAfter.gateway_seen_at).toBeNull();
      expect(revokedAfter.last_seen_at).toEqual(before.revoked.last_seen_at);
      const foreignAfter = await device(foreignChild);
      expect(foreignAfter.gateway_seen_at).toBeNull();
      expect(foreignAfter.last_seen_at).toEqual(before.foreign.last_seen_at);
    });

    it('an advancing report sets last_seen_at to cloud time, whatever the gateway clock says', async () => {
      const gw = await makeGateway();
      const t = await claimTerminal(gw);
      const reported = new Date(Date.now() - minutes(60));

      await beat(gw, { terminals: [{ id: t, lastSeenAt: reported.toISOString() }] });

      const row = await device(t);
      expect(new Date(row.gateway_seen_at).getTime()).toBe(reported.getTime());
      expect(Date.now() - new Date(row.last_seen_at).getTime()).toBeLessThan(minutes(1));
    });

    it('a repeated lastSeenAt does not refresh last_seen_at', async () => {
      const gw = await makeGateway();
      const t = await claimTerminal(gw);
      const reported = new Date(Date.now() - minutes(5)).toISOString();

      await beat(gw, { terminals: [{ id: t, lastSeenAt: reported }] });
      const first = await device(t);
      await new Promise((r) => setTimeout(r, 20));
      await beat(gw, { terminals: [{ id: t, lastSeenAt: reported }] });
      await beat(gw, {
        terminals: [{ id: t, lastSeenAt: new Date(Date.now() - minutes(9)).toISOString() }],
      });
      await beat(gw, { terminals: [{ id: t, lastSeenAt: null }] });

      expect((await device(t)).last_seen_at).toEqual(first.last_seen_at);
    });

    it('a later report does advance it again', async () => {
      const gw = await makeGateway();
      const t = await claimTerminal(gw);
      await beat(gw, {
        terminals: [{ id: t, lastSeenAt: new Date(Date.now() - minutes(5)).toISOString() }],
      });
      const first = await device(t);
      await new Promise((r) => setTimeout(r, 20));
      await beat(gw, {
        terminals: [{ id: t, lastSeenAt: new Date(Date.now() - minutes(1)).toISOString() }],
      });
      expect(new Date((await device(t)).last_seen_at).getTime()).toBeGreaterThan(
        new Date(first.last_seen_at).getTime()
      );
    });

    it('offline-paired terminal appears as a child marked paired_offline', async () => {
      const gw = await makeGateway();
      const id = randomUUID();

      await beat(gw, {
        terminals: [
          {
            id,
            lastSeenAt: new Date().toISOString(),
            offlinePaired: { deviceType: 'kds', name: 'Šank' },
          },
        ],
      });
      // A second report must neither duplicate nor overwrite it.
      await beat(gw, {
        terminals: [{ id, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'Drugo' } }],
      });

      const row = await device(id);
      expect(row.parent_device_id).toBe(gw.id);
      expect(row.tenant_id).toBe(gw.tenantId);
      expect(row.paired_offline).toBe(true);
      expect(row.device_type).toBe('kds');
      expect(row.name).toBe('Šank');
      expect(row.credential_hash).toBeNull();
    });

    describe('audit of an approval given on a till while the cloud was unreachable', () => {
      async function employee(tenantId: string): Promise<string> {
        const id = randomUUID();
        await db.execute(
          sql`insert into employees (id, tenant_id, first_name) values (${id}, ${tenantId}, 'Menadžer')`
        );
        return id;
      }
      async function audits(terminalId: string): Promise<any[]> {
        const r: any = await db.execute(
          sql`select * from audit_logs where resource_id = ${terminalId} and action = 'device.request.approve'`
        );
        return r.rows;
      }

      it('names the approving employee, once, on the beat that registers the terminal', async () => {
        const gw = await makeGateway();
        const manager = await employee(gw.tenantId);
        const id = randomUUID();
        const entry = {
          id,
          lastSeenAt: null,
          offlinePaired: { deviceType: 'pos', name: 'Kasa 3', approvedByEmployeeId: manager },
        };

        await beat(gw, { terminals: [entry] });
        await beat(gw, { terminals: [entry] }); // reported again: no second entry

        const rows = await audits(id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          tenant_id: gw.tenantId,
          actor_type: 'employee',
          actor_id: manager,
          resource_type: 'device',
        });
        expect(rows[0].metadata).toMatchObject({
          gatewayDeviceId: gw.id,
          offline: true,
          approvedByEmployeeId: manager,
        });
        expect(rows[0].after).toMatchObject({ deviceType: 'pos', name: 'Kasa 3' });
      });

      it('an employee of another tenant is never recorded as the approver: the gateway is the actor', async () => {
        const gw = await makeGateway();
        const stranger = await employee(await makeTenant('hb-other'));
        const id = randomUUID();

        await beat(gw, {
          terminals: [
            {
              id,
              lastSeenAt: null,
              offlinePaired: { deviceType: 'pos', name: 'K', approvedByEmployeeId: stranger },
            },
          ],
        });

        const [row] = await audits(id);
        expect(row).toMatchObject({
          tenant_id: gw.tenantId,
          actor_type: 'device',
          actor_id: gw.id,
        });
        expect(row.metadata).toMatchObject({
          approvedByEmployeeId: null,
          reportedApproverUnknown: stranger,
        });
      });

      it('a gateway that reports no approver (pre-v22) is audited with the gateway as the actor', async () => {
        const gw = await makeGateway();
        const id = randomUUID();
        await beat(gw, {
          terminals: [{ id, lastSeenAt: null, offlinePaired: { deviceType: 'kds', name: 'K' } }],
        });
        const [row] = await audits(id);
        expect(row).toMatchObject({ actor_type: 'device', actor_id: gw.id });
        expect(row.metadata.approvedByEmployeeId).toBeNull();
      });

      it('an id this beat did not register (someone else holds it) writes no approval entry', async () => {
        const mine = await makeGateway();
        const manager = await employee(mine.tenantId);
        const theirTerminal = await claimTerminal(await makeGateway());

        await beat(mine, {
          terminals: [
            {
              id: theirTerminal,
              lastSeenAt: null,
              offlinePaired: { deviceType: 'pos', name: 'X', approvedByEmployeeId: manager },
            },
          ],
        });
        expect(await audits(theirTerminal)).toHaveLength(0);
      });
    });

    it('an offline-paired entry cannot take over a device id that belongs to someone else', async () => {
      const mine = await makeGateway();
      const theirs = await makeGateway();
      const theirTerminal = await claimTerminal(theirs);

      await beat(mine, {
        terminals: [
          { id: theirTerminal, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'X' } },
        ],
      });

      const row = await device(theirTerminal);
      expect(row.parent_device_id).toBe(theirs.id);
      expect(row.paired_offline).toBe(false);
    });

    it('lists an offline-paired child of this gateway as linked, and keeps listing it on later beats', async () => {
      const gw = await makeGateway();
      const id = randomUUID();
      const report = { id, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'Kasa 2' } };

      const first = await beat(gw, { terminals: [report] });
      expect(first.linkedOfflineTerminalIds).toEqual([id]);

      // The gateway may have missed the answer: the same report must be answered the same way.
      const second = await beat(gw, { terminals: [report] });
      expect(second.linkedOfflineTerminalIds).toEqual([id]);
    });

    it('does not list an id another gateway of the same tenant already holds', async () => {
      const mine = await makeGateway();
      const theirs = await makeGateway(mine.tenantId);
      const theirTerminal = await claimTerminal(theirs);
      const ownChild = randomUUID();

      const res = await beat(mine, {
        terminals: [
          { id: theirTerminal, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'X' } },
          { id: ownChild, lastSeenAt: null, offlinePaired: { deviceType: 'kds', name: 'Šank' } },
        ],
      });

      // Control: the legitimate id in the same report is listed, so the refusal is the
      // predicate at work and not a response that never lists anything.
      expect(res.linkedOfflineTerminalIds).toEqual([ownChild]);
      expect(res.linkedOfflineTerminalIds).not.toContain(theirTerminal);
    });

    it('does not list an id that belongs to another tenant', async () => {
      const mine = await makeGateway();
      const stranger = await makeGateway();
      const foreign = await claimTerminal(stranger);
      const ownChild = randomUUID();

      const res = await beat(mine, {
        terminals: [
          { id: foreign, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'X' } },
          { id: ownChild, lastSeenAt: null, offlinePaired: { deviceType: 'pos', name: 'Y' } },
        ],
      });

      expect(res.linkedOfflineTerminalIds).toEqual([ownChild]);
      expect(res.linkedOfflineTerminalIds).not.toContain(foreign);
      expect((await device(foreign)).tenant_id).toBe(stranger.tenantId);
    });

    it('does not list an offline-paired id that another gateway of the same tenant paired first', async () => {
      const mine = await makeGateway();
      const theirs = await makeGateway(mine.tenantId);
      const contested = randomUUID();
      const offline = { deviceType: 'pos', name: 'Kasa' };
      // Their row is itself paired_offline, so only the parent predicate can tell it from mine.
      const theirs1 = await beat(theirs, {
        terminals: [{ id: contested, lastSeenAt: null, offlinePaired: offline }],
      });
      expect(theirs1.linkedOfflineTerminalIds).toEqual([contested]);

      const res = await beat(mine, {
        terminals: [{ id: contested, lastSeenAt: null, offlinePaired: offline }],
      });

      expect(res.linkedOfflineTerminalIds).toEqual([]);
      expect((await device(contested)).parent_device_id).toBe(theirs.id);
    });

    it('does not list an offline-paired id held by a gateway of another tenant', async () => {
      const mine = await makeGateway();
      const stranger = await makeGateway();
      const contested = randomUUID();
      const offline = { deviceType: 'kds', name: 'Šank' };
      await beat(stranger, {
        terminals: [{ id: contested, lastSeenAt: null, offlinePaired: offline }],
      });

      const res = await beat(mine, {
        terminals: [{ id: contested, lastSeenAt: null, offlinePaired: offline }],
      });

      expect(res.linkedOfflineTerminalIds).toEqual([]);
      expect((await device(contested)).tenant_id).toBe(stranger.tenantId);
    });

    it('lists nothing for a plain report without offlinePaired entries', async () => {
      const gw = await makeGateway();
      const t = await claimTerminal(gw);
      const res = await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });
      expect(res.linkedOfflineTerminalIds).toEqual([]);
    });

    it('legacyTerminalCount is stored on the gateway row', async () => {
      const gw = await makeGateway();
      await beat(gw, { legacyTerminalCount: 7 });
      expect((await device(gw.id)).legacy_terminal_count).toBe(7);
    });

    it('stores valid LAN addresses and drops public ones', async () => {
      const gw = await makeGateway();
      await beat(gw, { lanUrls: ['http://192.168.1.20:3001', 'https://evil.example.com'] });
      expect((await device(gw.id)).lan_urls).toEqual(['http://192.168.1.20:3001']);
    });

    it('old gateways that send only a credential still get 200', async () => {
      const gw = await makeGateway();
      const res = await service.heartbeat(gw.id, { credential: gw.credential });
      expect(res).toEqual({
        deviceId: gw.id,
        lastSeenAt: expect.any(Date),
        nextHeartbeatSec: 45,
        revokedTerminalIds: [],
        linkedOfflineTerminalIds: [],
      });
    });
  });

  describe('revocations', () => {
    it('revoked children are returned, and only this gateway’s', async () => {
      const g1 = await makeGateway();
      const g2 = await makeGateway(g1.tenantId);
      const mine = await claimTerminal(g1);
      const alive = await claimTerminal(g1);
      const theirs = await claimTerminal(g2);
      await db.execute(
        sql`update devices set status = 'revoked', revoked_at = now() where id in (${mine}, ${theirs})`
      );

      const res = await beat(g1);

      expect(res.revokedTerminalIds).toEqual([mine]);
      expect(res.revokedTerminalIds).not.toContain(alive);
      expect(res.revokedTerminalIds).not.toContain(theirs);
    });

    it('lists only revocations of the last 7 days, so the answer does not grow for ever', async () => {
      const g1 = await makeGateway();
      const recent = await claimTerminal(g1);
      const old = await claimTerminal(g1);
      await db.execute(
        sql`update devices set status = 'revoked', revoked_at = now() - interval '6 days' where id = ${recent}`
      );
      await db.execute(
        sql`update devices set status = 'revoked', revoked_at = now() - interval '8 days' where id = ${old}`
      );

      const res = await beat(g1);

      expect(res.revokedTerminalIds).toEqual([recent]);
    });
  });

  describe('connect evidence', () => {
    it('connect is claimed on cloud time, whatever the gateway clock says', async () => {
      const gw = await makeGateway();
      const t = await approvedTerminal(gw);
      const behind = new Date(Date.now() - minutes(60)).toISOString();

      // Nothing seen yet: a report that did not advance is no evidence.
      await beat(gw, { terminals: [{ id: t, lastSeenAt: null }] });
      expect(await step(gw.tenantId)).toBeUndefined();

      await beat(gw, { terminals: [{ id: t, lastSeenAt: behind }] });
      expect(await step(gw.tenantId)).toEqual({ status: 'done', result_ref: gw.id });
    });

    it('a terminal that was never approved in the cloud is no evidence', async () => {
      const gw = await makeGateway();
      await beat(gw, {
        terminals: [
          {
            id: randomUUID(),
            lastSeenAt: new Date().toISOString(),
            offlinePaired: { deviceType: 'pos', name: 'Stara kasa' },
          },
        ],
      });
      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('a terminal paired with a retired till code is no evidence any more', async () => {
      const gw = await makeGateway();
      const t = await claimTerminal(gw);
      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });
      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('a terminal heard from before its approval (cloud time) is no evidence', async () => {
      const gw = await makeGateway();
      const t = await approvedTerminal(gw);
      // Push the approval an hour into the future: the terminal's cloud last_seen_at (now) is
      // then EARLIER than decided_at, whatever the gateway reports.
      await db.execute(
        sql`update terminal_pairing_requests set decided_at = now() + interval '1 hour'
            where terminal_device_id = ${t}`
      );

      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });

      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('only an approved request counts: the same terminal under a withdrawn one is no evidence', async () => {
      const gw = await makeGateway();
      const t = await approvedTerminal(gw);
      await db.execute(
        sql`update terminal_pairing_requests set status = 'withdrawn' where terminal_device_id = ${t}`
      );

      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });

      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('a request row of another tenant on this gateway is no evidence, even seen after decided_at', async () => {
      // tenant_id is a plain column: nothing but the tenant predicate stops a request row that
      // names another tenant from counting for this gateway. Everything else matches: same
      // gateway, approved, its terminal a child of this gateway, heard from after decided_at.
      const gw = await makeGateway();
      const t = await approvedTerminal(gw);
      const otherTenant = await makeTenant('drugi');
      await db.execute(
        sql`update terminal_pairing_requests set tenant_id = ${otherTenant}
            where terminal_device_id = ${t}`
      );

      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });

      expect(await step(gw.tenantId)).toBeUndefined();
      expect(await step(otherTenant)).toBeUndefined();
    });

    it("another gateway's approval is no evidence for this gateway's terminal", async () => {
      const gw = await makeGateway();
      const other = await makeGateway(gw.tenantId);
      const t = await approvedTerminal(gw);
      // The approval names another gateway of the same tenant; the terminal is still gw's child.
      await db.execute(
        sql`update terminal_pairing_requests set gateway_device_id = ${other.id}
            where terminal_device_id = ${t}`
      );

      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });

      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('a heartbeat with no terminals does not claim connect', async () => {
      const gw = await makeGateway();
      await approvedTerminal(gw);
      await beat(gw);
      expect(await step(gw.tenantId)).toBeUndefined();
    });

    it('upgrades a skipped connect to done', async () => {
      const gw = await makeGateway();
      const t = await approvedTerminal(gw);
      await db.execute(
        sql`insert into onboarding_steps (tenant_id, step_key, status) values (${gw.tenantId}, 'connect', 'skipped')`
      );

      await beat(gw, { terminals: [{ id: t, lastSeenAt: new Date().toISOString() }] });

      expect((await step(gw.tenantId)).status).toBe('done');
    });
  });

  describe('credential order', () => {
    it('a revoked device with a valid credential gets DEVICE_REVOKED, a wrong credential gets the uniform 401', async () => {
      const gw = await makeGateway();
      await db.execute(sql`update devices set status = 'revoked' where id = ${gw.id}`);

      const revoked: any = await beat(gw).catch((e) => e);
      expect(revoked).toBeInstanceOf(UnauthorizedException);
      expect(revoked.getResponse()).toEqual({
        code: 'DEVICE_REVOKED',
        message: 'Device is revoked',
      });

      const wrong: any = await service.heartbeat(gw.id, { credential: 'not-it' }).catch((e) => e);
      expect(wrong).toBeInstanceOf(UnauthorizedException);
      expect(wrong.getResponse()).toEqual(expect.not.objectContaining({ code: expect.anything() }));
    });
  });
});
