import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { DeviceService } from '../../src/modules/devices/device.service';
import type { AuthenticatedGateway } from '../../src/modules/devices/gateway-device-auth.guard';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Terminal pairing requests against real SQL. Every refusal below is a predicate of a claiming
 * UPDATE or a scoped read (status, expiry, tenant, gateway, location); a hand-rolled fake DB does
 * not evaluate those, so this is the tier that proves them. Each case also asserts what did NOT
 * happen (no device row, the request still pending), because a refusal that leaves a terminal
 * behind is the defect the claim exists to prevent.
 */
describe('terminal pairing requests (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeviceService;

  const sha = (v: string) => createHash('sha256').update(v).digest('hex');

  interface Fixture {
    tenantId: string;
    loc1: string;
    loc2: string;
    gw1: AuthenticatedGateway;
    gw2: AuthenticatedGateway;
    station1: string;
    station2: string;
    employeeId: string;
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
    const station = async (locationId: string) => {
      const id = randomUUID();
      await db.execute(
        sql`insert into kitchen_stations (id, tenant_id, location_id, code, name)
            values (${id}, ${tenantId}, ${locationId}, ${'K' + id.slice(0, 4)}, 'Kuhinja')`
      );
      return id;
    };
    const employeeId = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name) values (${employeeId}, ${tenantId}, 'Vlasnik')`
    );
    const loc1 = await loc('L1');
    const loc2 = await loc('L2');
    return {
      tenantId,
      loc1,
      loc2,
      gw1: await gateway(loc1),
      gw2: await gateway(loc2),
      station1: await station(loc1),
      station2: await station(loc2),
      employeeId,
    };
  }

  function item(
    overrides: Partial<{
      localRequestId: string;
      deviceType: 'pos' | 'kds';
      suggestedName: string;
      verificationCode: string;
      expiresAt: string;
    }> = {}
  ) {
    return {
      localRequestId: randomUUID(),
      deviceType: 'pos' as const,
      suggestedName: 'Kasa 2',
      verificationCode: String(100000 + Math.floor(Math.random() * 899999)),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      ...overrides,
    };
  }

  /** Submits one request through the gateway route's service method; returns the cloud row id. */
  async function submit(
    gw: AuthenticatedGateway,
    overrides: Parameters<typeof item>[0] = {}
  ): Promise<{ id: string; localRequestId: string }> {
    const it = item(overrides);
    await service.submitTerminalRequests(gw, [it]);
    const r: any = await db.execute(
      sql`select id from terminal_pairing_requests
          where gateway_device_id = ${gw.id} and local_request_id = ${it.localRequestId}`
    );
    return { id: r.rows[0].id, localRequestId: it.localRequestId };
  }

  async function requestRow(id: string): Promise<any> {
    const r: any = await db.execute(sql`select * from terminal_pairing_requests where id = ${id}`);
    return r.rows[0];
  }

  async function terminalCount(gatewayId: string): Promise<number> {
    const r: any = await db.execute(
      sql`select count(*)::int as n from devices where parent_device_id = ${gatewayId}`
    );
    return r.rows[0].n;
  }

  async function refusal(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
    const err: any = await p.then(
      () => {
        throw new Error('expected a refusal, got success');
      },
      (e) => e
    );
    const body = err.getResponse?.();
    return { status: err.getStatus?.(), code: typeof body === 'object' ? body.code : undefined };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeviceService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('migration 0046', () => {
    it('creates the table with the locator column and a unique (gateway, local request) key', async () => {
      const cols: any = await db.execute(
        sql`select column_name from information_schema.columns
            where table_name = 'terminal_pairing_requests'`
      );
      const names = cols.rows.map((r: any) => r.column_name).sort();
      expect(names).toEqual(
        [
          'acknowledged_at',
          'created_at',
          'decided_at',
          'decided_by_employee_id',
          'device_type',
          'expires_at',
          'gateway_device_id',
          'id',
          'kitchen_station_id',
          'local_request_id',
          'location_id',
          'pending_locator_token',
          'status',
          'suggested_name',
          'terminal_device_id',
          'tenant_id',
          'unapplied_at',
          'unapplied_reason',
          'verification_code',
        ].sort()
      );

      const f = await makeTenant('mig');
      const localRequestId = randomUUID();
      const insert = () =>
        db.execute(
          sql`insert into terminal_pairing_requests
                (tenant_id, location_id, gateway_device_id, local_request_id, device_type,
                 suggested_name, verification_code, expires_at)
              values (${f.tenantId}, ${f.loc1}, ${f.gw1.id}, ${localRequestId}, 'pos', 'Kasa',
                      '123456', now() + interval '5 minutes')`
        );
      await insert();
      await expect(insert()).rejects.toThrow();
    });

    it('refuses a status outside the five it allows (pending, approved, rejected, expired, withdrawn)', async () => {
      const f = await makeTenant('chk');
      const { id } = await submit(f.gw1);
      for (const bad of ['collected', 'unapplied']) {
        await expect(
          db.execute(sql`update terminal_pairing_requests set status = ${bad} where id = ${id}`)
        ).rejects.toThrow();
      }
      // Each of the five is accepted (0047 added 'withdrawn').
      for (const status of ['approved', 'rejected', 'expired', 'withdrawn', 'pending']) {
        await db.execute(
          sql`update terminal_pairing_requests set status = ${status} where id = ${id}`
        );
      }
    });
  });

  describe('migration 0048', () => {
    it("adds unapplied_at and unapplied_reason; the reason is one of the gateway's two", async () => {
      const f = await makeTenant('chk48');
      const { id } = await submit(f.gw1);
      for (const reason of ['not_applied', 'lost']) {
        await db.execute(
          sql`update terminal_pairing_requests set unapplied_reason = ${reason} where id = ${id}`
        );
      }
      await expect(
        db.execute(
          sql`update terminal_pairing_requests set unapplied_reason = 'approved' where id = ${id}`
        )
      ).rejects.toThrow();
    });
  });

  describe('submitTerminalRequests', () => {
    it('stores the request under the gateway tenant and location and caps its life at 10 minutes', async () => {
      const f = await makeTenant('sub');
      const it = item({ expiresAt: new Date(Date.now() + 3600_000).toISOString() });

      const res = await service.submitTerminalRequests(f.gw1, [it]);

      expect(res.accepted).toEqual([it.localRequestId]);
      const r: any = await db.execute(
        sql`select *, extract(epoch from (expires_at - now())) as left_sec
            from terminal_pairing_requests where local_request_id = ${it.localRequestId}`
      );
      const row = r.rows[0];
      expect(row).toMatchObject({
        tenant_id: f.tenantId,
        location_id: f.loc1,
        gateway_device_id: f.gw1.id,
        status: 'pending',
        verification_code: it.verificationCode,
        device_type: 'pos',
      });
      expect(Number(row.left_sec)).toBeLessThanOrEqual(600);
      expect(Number(row.left_sec)).toBeGreaterThan(590);
    });

    it('holds at most 5 pending requests per gateway: a 6th is neither stored nor accepted', async () => {
      const f = await makeTenant('cap');
      const five = [item(), item(), item(), item(), item()];
      expect((await service.submitTerminalRequests(f.gw1, five)).accepted).toHaveLength(5);

      const sixth = item();
      // Re-sending the five alongside the sixth: the five stay accepted, the sixth is refused.
      const res = await service.submitTerminalRequests(f.gw1, [...five, sixth]);
      expect(res.accepted.sort()).toEqual(five.map((i) => i.localRequestId).sort());
      const stored: any = await db.execute(
        sql`select count(*)::int as n from terminal_pairing_requests where gateway_device_id = ${f.gw1.id}`
      );
      expect(stored.rows[0].n).toBe(5);

      // Another gateway of the same tenant has its own allowance.
      expect((await service.submitTerminalRequests(f.gw2, [item()])).accepted).toHaveLength(1);

      // A decided or expired request frees its slot.
      const [first] = five;
      await db.execute(
        sql`update terminal_pairing_requests set expires_at = now() - interval '1 second'
            where local_request_id = ${first.localRequestId}`
      );
      expect((await service.submitTerminalRequests(f.gw1, [sixth])).accepted).toEqual([
        sixth.localRequestId,
      ]);
      const seventh = item();
      expect((await service.submitTerminalRequests(f.gw1, [seventh])).accepted).toEqual([]);
    });

    it('keeps a shorter expiry the gateway gave', async () => {
      const f = await makeTenant('sub2');
      const it = item({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
      await service.submitTerminalRequests(f.gw1, [it]);
      const r: any = await db.execute(
        sql`select extract(epoch from (expires_at - now())) as left_sec
            from terminal_pairing_requests where local_request_id = ${it.localRequestId}`
      );
      expect(Number(r.rows[0].left_sec)).toBeLessThanOrEqual(61);
    });

    it('a re-submit never changes a request: not a decided one, not the code of a pending one', async () => {
      const f = await makeTenant('resub');
      const first = item({ verificationCode: '111111' });
      await service.submitTerminalRequests(f.gw1, [first]);
      const again = await service.submitTerminalRequests(f.gw1, [
        { ...first, verificationCode: '222222' },
      ]);
      expect(again.accepted).toEqual([first.localRequestId]);
      const r: any = await db.execute(
        sql`select id, verification_code from terminal_pairing_requests
            where local_request_id = ${first.localRequestId}`
      );
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].verification_code).toBe('111111');

      await service.rejectTerminalRequest(f.tenantId, r.rows[0].id, f.employeeId);
      await service.submitTerminalRequests(f.gw1, [first]);
      expect((await requestRow(r.rows[0].id)).status).toBe('rejected');
    });
  });

  describe('listTerminalRequests', () => {
    it('lists only pending, unexpired requests of this tenant and location, newest first, with duplicates flagged', async () => {
      const f = await makeTenant('list');
      const other = await makeTenant('list-other');

      const older = await submit(f.gw1, { verificationCode: '424242' });
      await db.execute(
        sql`update terminal_pairing_requests set created_at = now() - interval '1 minute'
            where id = ${older.id}`
      );
      const newer = await submit(f.gw1, { verificationCode: '424242' });
      const single = await submit(f.gw1, { verificationCode: '515151' });
      await db.execute(
        sql`update terminal_pairing_requests set created_at = now() - interval '30 seconds'
            where id = ${single.id}`
      );
      const expired = await submit(f.gw1);
      await db.execute(
        sql`update terminal_pairing_requests set expires_at = now() - interval '1 second'
            where id = ${expired.id}`
      );
      const decided = await submit(f.gw1);
      await service.rejectTerminalRequest(f.tenantId, decided.id, f.employeeId);
      await submit(f.gw2); // other location of the same tenant
      await submit(other.gw1, { verificationCode: '424242' }); // other tenant

      const list = await service.listTerminalRequests(f.tenantId, f.loc1);

      expect(list.map((r) => r.id)).toEqual([newer.id, single.id, older.id]);
      expect(Object.fromEntries(list.map((r) => [r.id, r.duplicateCode]))).toEqual({
        [newer.id]: true,
        [older.id]: true,
        [single.id]: false,
      });
      expect(list[0]).toMatchObject({
        deviceType: 'pos',
        suggestedName: 'Kasa 2',
        verificationCode: '424242',
      });
    });

    it('answers an empty list for another tenant asking about this location', async () => {
      const f = await makeTenant('list-x');
      const other = await makeTenant('list-y');
      await submit(f.gw1);
      expect(await service.listTerminalRequests(other.tenantId, f.loc1)).toEqual([]);
    });
  });

  describe('approveTerminalRequest', () => {
    it('creates exactly one terminal under the request gateway and audits the employee', async () => {
      const f = await makeTenant('appr');
      const { id } = await submit(f.gw1);

      const res = await service.approveTerminalRequest(
        f.tenantId,
        id,
        { name: 'Kasa šank' },
        f.employeeId
      );

      const dev: any = await db.execute(
        sql`select * from devices where id = ${res.terminalDeviceId}`
      );
      expect(dev.rows[0]).toMatchObject({
        tenant_id: f.tenantId,
        location_id: f.loc1,
        parent_device_id: f.gw1.id,
        device_type: 'pos',
        name: 'Kasa šank',
        status: 'active',
        credential_hash: null,
        kitchen_station_id: null,
      });
      expect(await terminalCount(f.gw1.id)).toBe(1);
      const row = await requestRow(id);
      expect(row).toMatchObject({
        status: 'approved',
        terminal_device_id: res.terminalDeviceId,
        decided_by_employee_id: f.employeeId,
      });
      expect(sha(row.pending_locator_token)).toBe(dev.rows[0].locator_hash);

      const audit: any = await db.execute(
        sql`select * from audit_logs where tenant_id = ${f.tenantId}
            and action = 'device.request.approve' and resource_id = ${id}`
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]).toMatchObject({ actor_type: 'employee', actor_id: f.employeeId });
      // The locator token is a secret: never in the audit trail.
      expect(JSON.stringify(audit.rows[0])).not.toContain(row.pending_locator_token);
    });

    it('a second approve is 409 REQUEST_NOT_PENDING and creates nothing', async () => {
      const f = await makeTenant('appr2');
      const { id } = await submit(f.gw1);
      await service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId);

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'REQUEST_NOT_PENDING' });
      expect(await terminalCount(f.gw1.id)).toBe(1);
    });

    it('reject then approve is 409 and creates nothing; the reject is audited', async () => {
      const f = await makeTenant('rej');
      const { id } = await submit(f.gw1);
      await service.rejectTerminalRequest(f.tenantId, id, f.employeeId);

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'REQUEST_NOT_PENDING' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect(await requestRow(id)).toMatchObject({
        status: 'rejected',
        decided_by_employee_id: f.employeeId,
      });
      const audit: any = await db.execute(
        sql`select actor_id from audit_logs where tenant_id = ${f.tenantId}
            and action = 'device.request.reject' and resource_id = ${id}`
      );
      expect(audit.rows).toEqual([{ actor_id: f.employeeId }]);
    });

    it('approve after expires_at is 409 and creates nothing', async () => {
      const f = await makeTenant('exp');
      const { id } = await submit(f.gw1);
      await db.execute(
        sql`update terminal_pairing_requests set expires_at = now() - interval '1 second'
            where id = ${id}`
      );

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'REQUEST_NOT_PENDING' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect((await requestRow(id)).status).toBe('pending');
    });

    it('a kitchen screen without a station is 400 STATION_REQUIRED and stays pending', async () => {
      const f = await makeTenant('kds');
      const { id } = await submit(f.gw1, { deviceType: 'kds' });

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Ekran' }, f.employeeId)
        )
      ).toEqual({ status: 400, code: 'STATION_REQUIRED' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect(await requestRow(id)).toMatchObject({ status: 'pending', decided_at: null });
    });

    it('a station of another location is 400 STATION_OTHER_LOCATION and stays pending', async () => {
      const f = await makeTenant('kds2');
      const other = await makeTenant('kds2-other');
      const { id } = await submit(f.gw1, { deviceType: 'kds' });

      for (const station of [f.station2, other.station1]) {
        expect(
          await refusal(
            service.approveTerminalRequest(
              f.tenantId,
              id,
              { name: 'Ekran', kitchenStationId: station },
              f.employeeId
            )
          )
        ).toEqual({ status: 400, code: 'STATION_OTHER_LOCATION' });
      }
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect((await requestRow(id)).status).toBe('pending');
    });

    it('a kitchen screen with a station of its location is created on that station', async () => {
      const f = await makeTenant('kds3');
      const { id } = await submit(f.gw1, { deviceType: 'kds' });

      const res = await service.approveTerminalRequest(
        f.tenantId,
        id,
        { name: 'Ekran', kitchenStationId: f.station1 },
        f.employeeId
      );

      const dev: any = await db.execute(
        sql`select device_type, kitchen_station_id from devices where id = ${res.terminalDeviceId}`
      );
      expect(dev.rows[0]).toEqual({ device_type: 'kds', kitchen_station_id: f.station1 });
      expect((await requestRow(id)).kitchen_station_id).toBe(f.station1);
    });

    it('a request of tenant B is 404 for tenant A, for approve and reject, and stays pending', async () => {
      const a = await makeTenant('ta');
      const b = await makeTenant('tb');
      const { id } = await submit(b.gw1);

      expect(
        await refusal(service.approveTerminalRequest(a.tenantId, id, { name: 'X' }, a.employeeId))
      ).toMatchObject({ status: 404 });
      expect(
        await refusal(service.rejectTerminalRequest(a.tenantId, id, a.employeeId))
      ).toMatchObject({ status: 404 });
      expect(await terminalCount(b.gw1.id)).toBe(0);
      expect((await requestRow(id)).status).toBe('pending');
    });

    it('two pending requests with the same number: 409 DUPLICATE_CODE, both stay pending', async () => {
      const f = await makeTenant('dup');
      const one = await submit(f.gw1, { verificationCode: '777777' });
      const two = await submit(f.gw1, { verificationCode: '777777' });

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, one.id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'DUPLICATE_CODE' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect((await requestRow(one.id)).status).toBe('pending');
      expect((await requestRow(two.id)).status).toBe('pending');

      // Rejecting the unknown one clears the way.
      await service.rejectTerminalRequest(f.tenantId, two.id, f.employeeId);
      await service.approveTerminalRequest(f.tenantId, one.id, { name: 'Kasa' }, f.employeeId);
      expect(await terminalCount(f.gw1.id)).toBe(1);
    });

    it('the same number at another location is not a duplicate', async () => {
      const f = await makeTenant('dup2');
      const one = await submit(f.gw1, { verificationCode: '888888' });
      await submit(f.gw2, { verificationCode: '888888' });
      await service.approveTerminalRequest(f.tenantId, one.id, { name: 'Kasa' }, f.employeeId);
      expect(await terminalCount(f.gw1.id)).toBe(1);
    });

    it('a gateway moved to another location since the request: 409 GATEWAY_MOVED, stays pending', async () => {
      const f = await makeTenant('moved');
      const { id } = await submit(f.gw1);
      await db.execute(sql`update devices set location_id = ${f.loc2} where id = ${f.gw1.id}`);

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'GATEWAY_MOVED' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect((await requestRow(id)).status).toBe('pending');
    });

    it('a request whose gateway was revoked is refused and creates nothing', async () => {
      const f = await makeTenant('rev');
      const { id } = await submit(f.gw1);
      await service.revoke(f.gw1.id, f.tenantId);

      expect(
        await refusal(
          service.approveTerminalRequest(f.tenantId, id, { name: 'Kasa' }, f.employeeId)
        )
      ).toEqual({ status: 409, code: 'GATEWAY_NOT_ACTIVE' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
      expect((await requestRow(id)).status).toBe('pending');
    });
  });

  describe('gatewayDecisions / acknowledgeDecisions', () => {
    it('hands each gateway only its own decisions, once, with the locator until acknowledged', async () => {
      const f = await makeTenant('dec');
      const approved = await submit(f.gw1);
      const rejected = await submit(f.gw1);
      await submit(f.gw1); // still pending: not a decision
      const otherGw = await submit(f.gw2);
      await service.approveTerminalRequest(
        f.tenantId,
        approved.id,
        { name: 'Kasa 7' },
        f.employeeId
      );
      await service.rejectTerminalRequest(f.tenantId, rejected.id, f.employeeId);
      await service.approveTerminalRequest(f.tenantId, otherGw.id, { name: 'Tuđa' }, f.employeeId);

      const g2 = await service.gatewayDecisions(f.gw2);
      expect(g2.map((d) => d.localRequestId)).toEqual([otherGw.localRequestId]);

      const g1 = await service.gatewayDecisions(f.gw1);
      const byId = Object.fromEntries(g1.map((d) => [d.localRequestId, d]));
      expect(Object.keys(byId).sort()).toEqual(
        [approved.localRequestId, rejected.localRequestId].sort()
      );
      expect(byId[rejected.localRequestId]).toEqual({
        localRequestId: rejected.localRequestId,
        status: 'rejected',
      });
      const claim = byId[approved.localRequestId].claim!;
      const dev: any = await db.execute(sql`select * from devices where id = ${claim.deviceId}`);
      expect(claim).toEqual({
        deviceId: dev.rows[0].id,
        tenantId: f.tenantId,
        locationId: f.loc1,
        deviceType: 'pos',
        name: 'Kasa 7',
        kitchenStationId: null,
        locatorToken: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(sha(claim.locatorToken)).toBe(dev.rows[0].locator_hash);

      // Another gateway acknowledging these ids changes nothing.
      await service.acknowledgeDecisions(f.gw2, [approved.localRequestId, rejected.localRequestId]);
      expect(await service.gatewayDecisions(f.gw1)).toHaveLength(2);

      await service.acknowledgeDecisions(f.gw1, [approved.localRequestId, rejected.localRequestId]);
      expect(await service.gatewayDecisions(f.gw1)).toEqual([]);
      const row = await requestRow(approved.id);
      expect(row.pending_locator_token).toBeNull();
      expect(row.acknowledged_at).not.toBeNull();
      // G2's own decision is untouched by G1's acknowledge.
      expect(await service.gatewayDecisions(f.gw2)).toHaveLength(1);
    });

    it('a gateway of another tenant sees nothing, even holding the same gateway id shape', async () => {
      const f = await makeTenant('dec-t');
      const { id } = await submit(f.gw1);
      await service.rejectTerminalRequest(f.tenantId, id, f.employeeId);
      const stranger = await makeTenant('dec-s');
      // The gateway's real id with a foreign tenant: the tenant predicate alone must refuse it.
      expect(await service.gatewayDecisions({ ...f.gw1, tenantId: stranger.tenantId })).toEqual([]);
    });
  });

  // A till approved the request locally while the internet was down; the gateway withdraws the
  // cloud copy so the owner is no longer invited to approve a device that is already paired.
  describe('withdrawTerminalRequest', () => {
    it('withdraws a pending request: gone from the owner list, never a decision, no longer approvable', async () => {
      const f = await makeTenant('wd');
      const { id, localRequestId } = await submit(f.gw1);

      expect(await service.withdrawTerminalRequest(f.gw1, localRequestId)).toEqual({
        status: 'withdrawn',
      });

      const row = await requestRow(id);
      expect(row.status).toBe('withdrawn');
      expect(row.decided_at).not.toBeNull();
      expect(await service.listTerminalRequests(f.tenantId, f.loc1)).toEqual([]);
      expect(await service.gatewayDecisions(f.gw1)).toEqual([]);
      expect(
        await refusal(service.approveTerminalRequest(f.tenantId, id, { name: 'K' }, f.employeeId))
      ).toEqual({ status: 409, code: 'REQUEST_NOT_PENDING' });
      expect(await terminalCount(f.gw1.id)).toBe(0);
    });

    it('is idempotent: withdrawing again answers withdrawn and changes nothing', async () => {
      const f = await makeTenant('wd2');
      const { id, localRequestId } = await submit(f.gw1);
      await service.withdrawTerminalRequest(f.gw1, localRequestId);
      const decidedAt = (await requestRow(id)).decided_at;

      expect(await service.withdrawTerminalRequest(f.gw1, localRequestId)).toEqual({
        status: 'withdrawn',
      });
      expect((await requestRow(id)).decided_at).toEqual(decidedAt);
    });

    it('an approved request is 409 REQUEST_ALREADY_APPROVED, stays approved and is still reported', async () => {
      const f = await makeTenant('wd3');
      const { id, localRequestId } = await submit(f.gw1);
      const { terminalDeviceId } = await service.approveTerminalRequest(
        f.tenantId,
        id,
        { name: 'K' },
        f.employeeId
      );

      expect(await refusal(service.withdrawTerminalRequest(f.gw1, localRequestId))).toEqual({
        status: 409,
        code: 'REQUEST_ALREADY_APPROVED',
      });
      expect((await requestRow(id)).status).toBe('approved');
      // The gateway learns which cloud terminal to name from the decision, still unacknowledged.
      const [decision] = await service.gatewayDecisions(f.gw1);
      expect(decision.claim?.deviceId).toBe(terminalDeviceId);
    });

    it('a rejected request answers its status and stays rejected', async () => {
      const f = await makeTenant('wd4');
      const { id, localRequestId } = await submit(f.gw1);
      await service.rejectTerminalRequest(f.tenantId, id, f.employeeId);

      expect(await service.withdrawTerminalRequest(f.gw1, localRequestId)).toEqual({
        status: 'rejected',
      });
      expect((await requestRow(id)).status).toBe('rejected');
    });

    it("only the gateway's own request: another gateway, or a foreign tenant, gets 404 and it stays pending", async () => {
      const f = await makeTenant('wd5');
      const { id, localRequestId } = await submit(f.gw1);
      const stranger = await makeTenant('wd5s');

      expect(await refusal(service.withdrawTerminalRequest(f.gw2, localRequestId))).toEqual({
        status: 404,
        code: 'REQUEST_NOT_FOUND',
      });
      expect(
        await refusal(
          service.withdrawTerminalRequest({ ...f.gw1, tenantId: stranger.tenantId }, localRequestId)
        )
      ).toEqual({ status: 404, code: 'REQUEST_NOT_FOUND' });
      expect((await requestRow(id)).status).toBe('pending');
    });
  });

  // The gateway could not apply an owner's approval (its copy expired, a till approved it under
  // another id, the claim was unusable, the local store failed, or a restart lost the credential).
  describe('reportUnappliedDecisions', () => {
    async function approved(f: Fixture) {
      const req = await submit(f.gw1);
      const { terminalDeviceId } = await service.approveTerminalRequest(
        f.tenantId,
        req.id,
        { name: 'Kasa 3' },
        f.employeeId
      );
      return { ...req, terminalDeviceId };
    }
    async function deviceStatus(id: string): Promise<string> {
      const r: any = await db.execute(sql`select status from devices where id = ${id}`);
      return r.rows[0].status;
    }
    async function audits(resourceId: string): Promise<any[]> {
      const r: any = await db.execute(
        sql`select * from audit_logs where resource_id = ${resourceId} and action = 'device.request.unapplied'`
      );
      return r.rows;
    }

    it('not_applied: the row records it was never applied, the locator is cleared, the terminal revoked and audited', async () => {
      const f = await makeTenant('ua');
      const a = await approved(f);
      expect((await requestRow(a.id)).pending_locator_token).not.toBeNull();

      expect(
        await service.reportUnappliedDecisions(f.gw1, [
          { localRequestId: a.localRequestId, reason: 'not_applied' },
        ])
      ).toEqual({ unapplied: [a.localRequestId] });

      const row = await requestRow(a.id);
      // The owner did approve: the status says so, and unapplied_at says it never took effect.
      expect(row.status).toBe('approved');
      expect(row.unapplied_at).not.toBeNull();
      expect(row.unapplied_reason).toBe('not_applied');
      expect(row.pending_locator_token).toBeNull();
      expect(row.acknowledged_at).not.toBeNull();
      // The record of who approved it and which terminal it minted stays.
      expect(row.terminal_device_id).toBe(a.terminalDeviceId);
      expect(row.decided_by_employee_id).toBe(f.employeeId);
      expect(await deviceStatus(a.terminalDeviceId)).toBe('revoked');
      expect(await service.gatewayDecisions(f.gw1)).toEqual([]);
      const [audit] = await audits(a.id);
      expect(audit).toMatchObject({
        tenant_id: f.tenantId,
        actor_type: 'device',
        actor_id: f.gw1.id,
      });
      expect(audit.metadata).toMatchObject({
        reason: 'not_applied',
        terminalDeviceId: a.terminalDeviceId,
        terminalRevoked: true,
      });

      // Reporting it again claims nothing and writes nothing.
      expect(
        await service.reportUnappliedDecisions(f.gw1, [
          { localRequestId: a.localRequestId, reason: 'not_applied' },
        ])
      ).toEqual({ unapplied: [] });
      expect(await audits(a.id)).toHaveLength(1);
    });

    it('not_applied after the gateway acknowledged changes nothing: an acknowledged decision WAS applied', async () => {
      const f = await makeTenant('ua2');
      const a = await approved(f);
      await service.acknowledgeDecisions(f.gw1, [a.localRequestId]);

      expect(
        await service.reportUnappliedDecisions(f.gw1, [
          { localRequestId: a.localRequestId, reason: 'not_applied' },
        ])
      ).toEqual({ unapplied: [] });
      expect((await requestRow(a.id)).unapplied_at).toBeNull();
      expect(await deviceStatus(a.terminalDeviceId)).toBe('active');
    });

    it('lost: an acknowledged approval whose credential the gateway lost is unapplied and revoked', async () => {
      const f = await makeTenant('ua3');
      const a = await approved(f);
      await service.acknowledgeDecisions(f.gw1, [a.localRequestId]);

      expect(
        await service.reportUnappliedDecisions(f.gw1, [
          { localRequestId: a.localRequestId, reason: 'lost' },
        ])
      ).toEqual({ unapplied: [a.localRequestId] });
      const row = await requestRow(a.id);
      expect(row.unapplied_reason).toBe('lost');
      expect(row.unapplied_at).not.toBeNull();
      expect(await deviceStatus(a.terminalDeviceId)).toBe('revoked');
      // A second lost report claims nothing: unapplied_at is set once.
      expect(
        await service.reportUnappliedDecisions(f.gw1, [
          { localRequestId: a.localRequestId, reason: 'lost' },
        ])
      ).toEqual({ unapplied: [] });
      expect(await audits(a.id)).toHaveLength(1);
      expect((await audits(a.id))[0].metadata.reason).toBe('lost');
    });

    it('a pending, rejected or withdrawn request is never claimed', async () => {
      const f = await makeTenant('ua4');
      const pending = await submit(f.gw1);
      const rejected = await submit(f.gw1);
      await service.rejectTerminalRequest(f.tenantId, rejected.id, f.employeeId);
      const withdrawn = await submit(f.gw1);
      await service.withdrawTerminalRequest(f.gw1, withdrawn.localRequestId);

      const res = await service.reportUnappliedDecisions(
        f.gw1,
        [pending, rejected, withdrawn].flatMap((r) => [
          { localRequestId: r.localRequestId, reason: 'not_applied' as const },
          { localRequestId: r.localRequestId, reason: 'lost' as const },
        ])
      );
      expect(res).toEqual({ unapplied: [] });
      expect((await requestRow(pending.id)).status).toBe('pending');
      expect((await requestRow(rejected.id)).status).toBe('rejected');
      expect((await requestRow(withdrawn.id)).status).toBe('withdrawn');
    });

    it("only the gateway's own request: another gateway or a foreign tenant claims nothing, the terminal stays active", async () => {
      const f = await makeTenant('ua5');
      const a = await approved(f);
      const stranger = await makeTenant('ua5s');
      const report = [{ localRequestId: a.localRequestId, reason: 'not_applied' as const }];

      expect(await service.reportUnappliedDecisions(f.gw2, report)).toEqual({ unapplied: [] });
      // The gateway's real id with a foreign tenant: the tenant predicate alone must refuse it.
      expect(
        await service.reportUnappliedDecisions({ ...f.gw1, tenantId: stranger.tenantId }, report)
      ).toEqual({ unapplied: [] });

      const row = await requestRow(a.id);
      expect(row.unapplied_at).toBeNull();
      expect(row.pending_locator_token).not.toBeNull();
      expect(await deviceStatus(a.terminalDeviceId)).toBe('active');
      expect(await audits(a.id)).toHaveLength(0);
    });

    it('revokes only a terminal of this gateway and tenant, even if the row names another one', async () => {
      // terminal_device_id is a plain foreign key: nothing in the schema ties it to the tenant.
      // A row pointing at a foreign terminal must not let the report revoke it.
      const f = await makeTenant('ua6');
      const other = await makeTenant('ua6o');
      // (1) same tenant, another gateway's terminal: only the parent predicate refuses it.
      const req2 = await submit(f.gw2);
      const { terminalDeviceId: otherGatewayTerminal } = await service.approveTerminalRequest(
        f.tenantId,
        req2.id,
        { name: 'G2' },
        f.employeeId
      );
      // (2) another tenant's device hung under this gateway: only the tenant predicate refuses it.
      const foreignUnderGw1 = randomUUID();
      await db.execute(
        sql`insert into devices (id, tenant_id, location_id, device_type, name, parent_device_id)
            values (${foreignUnderGw1}, ${other.tenantId}, ${other.loc1}, 'pos', 'Tuđa', ${f.gw1.id})`
      );

      for (const target of [otherGatewayTerminal, foreignUnderGw1]) {
        const a = await approved(f);
        await db.execute(
          sql`update terminal_pairing_requests set terminal_device_id = ${target} where id = ${a.id}`
        );
        expect(
          await service.reportUnappliedDecisions(f.gw1, [
            { localRequestId: a.localRequestId, reason: 'not_applied' },
          ])
        ).toEqual({ unapplied: [a.localRequestId] });
        expect(await deviceStatus(target)).toBe('active');
        expect((await audits(a.id))[0].metadata.terminalRevoked).toBe(false);
      }
    });
  });

  describe('under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    it('acknowledge racing a could-not-apply report: exactly one wins, and the terminal follows it', async () => {
      for (let round = 0; round < 5; round++) {
        const f = await makeTenant(`race-ua${round}`);
        const req = await submit(f.gw1);
        const { terminalDeviceId } = await service.approveTerminalRequest(
          f.tenantId,
          req.id,
          { name: 'A' },
          f.employeeId
        );

        const [acked, reported] = await Promise.all([
          service.acknowledgeDecisions(f.gw1, [req.localRequestId]),
          service.reportUnappliedDecisions(f.gw1, [
            { localRequestId: req.localRequestId, reason: 'not_applied' },
          ]),
        ]);

        const ackWon = acked.length === 1;
        const reportWon = reported.unapplied.length === 1;
        expect([ackWon, reportWon].filter(Boolean)).toHaveLength(1);
        const row = await requestRow(req.id);
        const dev: any = await db.execute(
          sql`select status from devices where id = ${terminalDeviceId}`
        );
        expect(row.status).toBe('approved');
        expect(row.unapplied_at === null).toBe(ackWon);
        expect(dev.rows[0].status).toBe(ackWon ? 'active' : 'revoked');
        expect(row.pending_locator_token).toBeNull();
      }
    });

    it('two concurrent approves of one request: one terminal, one 409', async () => {
      const f = await makeTenant('race');
      const { id } = await submit(f.gw1);

      const results = await Promise.allSettled([
        service.approveTerminalRequest(f.tenantId, id, { name: 'A' }, f.employeeId),
        service.approveTerminalRequest(f.tenantId, id, { name: 'B' }, f.employeeId),
      ]);

      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0].reason.getStatus()).toBe(409);
      expect(lost[0].reason.getResponse().code).toBe('REQUEST_NOT_PENDING');
      expect(await terminalCount(f.gw1.id)).toBe(1);
      expect((await requestRow(id)).terminal_device_id).toBe(
        (won[0] as PromiseFulfilledResult<{ terminalDeviceId: string }>).value.terminalDeviceId
      );
    });

    it('approve racing reject: exactly one outcome, at most one terminal', async () => {
      const f = await makeTenant('race2');
      const { id } = await submit(f.gw1);

      const results = await Promise.allSettled([
        service.approveTerminalRequest(f.tenantId, id, { name: 'A' }, f.employeeId),
        service.rejectTerminalRequest(f.tenantId, id, f.employeeId),
      ]);

      const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(lost).toHaveLength(1);
      // The loser was refused by the claim, not by anything else that happens to throw.
      expect(lost[0].reason.getStatus()).toBe(409);
      expect(lost[0].reason.getResponse().code).toBe('REQUEST_NOT_PENDING');
      // The stored outcome is the winner's.
      const approveWon = results[0].status === 'fulfilled';
      const row = await requestRow(id);
      expect(row.status).toBe(approveWon ? 'approved' : 'rejected');
      expect(await terminalCount(f.gw1.id)).toBe(approveWon ? 1 : 0);
    });

    it('approve racing a withdraw: exactly one wins, and a terminal exists only if approve did', async () => {
      const f = await makeTenant('race3');
      const { id, localRequestId } = await submit(f.gw1);

      const results = await Promise.allSettled([
        service.approveTerminalRequest(f.tenantId, id, { name: 'A' }, f.employeeId),
        service.withdrawTerminalRequest(f.gw1, localRequestId),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const [approve, withdraw] = results;
      const row = await requestRow(id);
      if (approve.status === 'fulfilled') {
        // The withdraw lost to the claim and was told a cloud terminal exists.
        const reason = (withdraw as PromiseRejectedResult).reason;
        expect(reason.getStatus()).toBe(409);
        expect(reason.getResponse().code).toBe('REQUEST_ALREADY_APPROVED');
        expect(row.status).toBe('approved');
        expect(await terminalCount(f.gw1.id)).toBe(1);
      } else {
        expect(approve.reason.getResponse().code).toBe('REQUEST_NOT_PENDING');
        expect(row.status).toBe('withdrawn');
        expect(await terminalCount(f.gw1.id)).toBe(0);
      }
    });
  });
});
