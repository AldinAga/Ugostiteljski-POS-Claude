import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import * as schema from '../../database/schema';
import { DeviceService } from './device.service';
import { DeviceController } from './device.controller';
import {
  AcknowledgeTerminalDecisionsDto,
  ApproveTerminalRequestDto,
  OfflinePairedDto,
  ReportUnappliedTerminalDecisionsDto,
  SubmitTerminalRequestDto,
  SubmitTerminalRequestsDto,
  WithdrawTerminalRequestDto,
} from './device.dto';
import { GatewayDeviceAuthGuard } from './gateway-device-auth.guard';
import {
  PRINCIPAL_THROTTLE_KEY,
  PrincipalThrottleGuard,
} from '../../common/guards/principal-throttle.guard';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * The flow of the terminal-request methods against a recording fake DB: which statements run in
 * which order, what is written, and what is never reached after a refusal. The fake does NOT
 * evaluate WHERE clauses, so every predicate (status, expiry, tenant, gateway, location) is proven
 * against real SQL in test/postgres/terminal-requests.postgres.spec.ts, not here.
 */

/** A chainable query double: every builder method records itself and returns the chain; awaiting it yields `result`. */
function q(result: unknown, log: Array<[string, unknown[]]> = []) {
  const chain: any = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (res: any, rej: any) => Promise.resolve(result).then(res, rej);
      }
      return (...args: unknown[]) => {
        log.push([String(prop), args]);
        return chain;
      };
    },
  });
  return chain;
}

function makeDb() {
  const db: any = { select: jest.fn(), insert: jest.fn(), update: jest.fn(), execute: jest.fn() };
  db.transaction = jest.fn((cb: any) => cb(db));
  return db;
}

const REQ = '0c5e7a3d-2b1f-4e6a-9c8d-7f6e5d4c3b2a';
const GW = { id: 'gw-1', tenantId: 't1', locationId: 'loc-1' };

function pendingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REQ,
    tenantId: 't1',
    locationId: 'loc-1',
    gatewayDeviceId: 'gw-1',
    localRequestId: 'local-1',
    deviceType: 'pos',
    suggestedName: 'Kasa 2',
    verificationCode: '482173',
    status: 'approved',
    ...overrides,
  };
}

async function refusal(p: Promise<unknown>) {
  const err: any = await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e) => e
  );
  return { status: err.getStatus(), body: err.getResponse() };
}

describe('DeviceService — terminal requests (flow)', () => {
  let db: any;
  let service: DeviceService;

  beforeEach(() => {
    db = makeDb();
    service = new DeviceService(db);
  });

  describe('approveTerminalRequest', () => {
    it('registers one terminal under the request gateway, stores it on the request and audits the employee', async () => {
      const deviceValues: any[] = [];
      const requestSet: Array<[string, unknown[]]> = [];
      const auditValues: any[] = [];
      db.update
        .mockReturnValueOnce(q([pendingRow()])) // the claim
        .mockReturnValueOnce(q([{ id: REQ }], requestSet)); // terminal id + locator
      db.select
        .mockReturnValueOnce(q([])) // duplicate code: none
        .mockReturnValueOnce(q([{ id: 'gw-1', tenantId: 't1', locationId: 'loc-1' }])); // gateway
      db.insert.mockImplementation((table: unknown) => {
        if (table === schema.devices) {
          return {
            values: (v: any) => {
              deviceValues.push(v);
              return q([{ ...v }]);
            },
          };
        }
        return {
          values: (v: any) => {
            auditValues.push(v);
            return q(undefined);
          },
        };
      });

      const res = await service.approveTerminalRequest('t1', REQ, { name: ' Kasa šank ' }, 'emp-9');

      expect(deviceValues).toHaveLength(1);
      expect(deviceValues[0]).toMatchObject({
        tenantId: 't1',
        locationId: 'loc-1',
        parentDeviceId: 'gw-1',
        deviceType: 'pos',
        name: 'Kasa šank',
        credentialHash: null,
        kitchenStationId: null,
        status: 'active',
      });
      expect(res).toEqual({ terminalDeviceId: deviceValues[0].id });
      const set = requestSet.find(([m]) => m === 'set')![1][0] as any;
      expect(set.terminalDeviceId).toBe(deviceValues[0].id);
      expect(set.pendingLocatorToken).toMatch(/^[0-9a-f]{64}$/);
      expect(auditValues).toHaveLength(1);
      expect(auditValues[0]).toMatchObject({
        tenantId: 't1',
        actorType: 'employee',
        actorId: 'emp-9',
        action: 'device.request.approve',
        resourceId: REQ,
      });
      expect(JSON.stringify(auditValues[0])).not.toContain(set.pendingLocatorToken);
    });

    it('a kitchen screen without a station is STATION_REQUIRED before any terminal is written', async () => {
      db.update.mockReturnValueOnce(q([pendingRow({ deviceType: 'kds' })]));

      const r = await refusal(service.approveTerminalRequest('t1', REQ, { name: 'E' }, 'emp-9'));

      expect(r.status).toBe(400);
      expect(r.body).toEqual({
        code: 'STATION_REQUIRED',
        message: 'Izaberite stanicu za kuhinjski ekran.',
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a duplicate number is DUPLICATE_CODE with the plan message, before any terminal is written', async () => {
      db.update.mockReturnValueOnce(q([pendingRow()]));
      db.select.mockReturnValueOnce(q([{ id: 'req-2' }]));

      const r = await refusal(service.approveTerminalRequest('t1', REQ, { name: 'K' }, 'emp-9'));

      expect(r.status).toBe(409);
      expect(r.body).toEqual({
        code: 'DUPLICATE_CODE',
        message: 'Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete.',
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a lost claim on a request this tenant has is 409 REQUEST_NOT_PENDING', async () => {
      db.update.mockReturnValueOnce(q([]));
      db.select.mockReturnValueOnce(q([{ id: REQ }]));

      const r = await refusal(service.approveTerminalRequest('t1', REQ, { name: 'K' }, 'emp-9'));

      expect(r).toEqual({
        status: 409,
        body: {
          code: 'REQUEST_NOT_PENDING',
          message: 'Zahtev više ne čeka odobrenje. Osvežite stranu.',
        },
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a lost claim on a request this tenant does not have is 404', async () => {
      db.update.mockReturnValueOnce(q([]));
      db.select.mockReturnValueOnce(q([]));

      const r = await refusal(service.approveTerminalRequest('t1', REQ, { name: 'K' }, 'emp-9'));

      expect(r.status).toBe(404);
    });

    it('a malformed id is 404 without touching the database', async () => {
      const r = await refusal(service.approveTerminalRequest('t1', 'nope', { name: 'K' }, 'emp-9'));
      expect(r.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('gatewayDecisions / acknowledgeDecisions', () => {
    it('maps an approved row to a claim with the locator, and a rejected row to its status alone', async () => {
      db.select.mockReturnValueOnce(
        q([
          {
            localRequestId: 'l-1',
            status: 'approved',
            locatorToken: 'ab'.repeat(32),
            deviceId: 'dev-1',
            tenantId: 't1',
            locationId: 'loc-1',
            deviceType: 'pos',
            name: 'Kasa',
            kitchenStationId: null,
          },
          { localRequestId: 'l-2', status: 'rejected', locatorToken: null, deviceId: null },
        ])
      );

      expect(await service.gatewayDecisions(GW)).toEqual([
        {
          localRequestId: 'l-1',
          status: 'approved',
          claim: {
            deviceId: 'dev-1',
            tenantId: 't1',
            locationId: 'loc-1',
            deviceType: 'pos',
            name: 'Kasa',
            kitchenStationId: null,
            locatorToken: 'ab'.repeat(32),
          },
        },
        { localRequestId: 'l-2', status: 'rejected' },
      ]);
    });

    it('acknowledge stamps the rows and clears the plaintext locator', async () => {
      const log: Array<[string, unknown[]]> = [];
      db.update.mockReturnValueOnce(q([], log));

      await service.acknowledgeDecisions(GW, ['l-1']);

      const set = log.find(([m]) => m === 'set')![1][0] as any;
      expect(set.pendingLocatorToken).toBeNull();
      expect(set.acknowledgedAt).toBeDefined();
    });

    it('acknowledging nothing writes nothing', async () => {
      await service.acknowledgeDecisions(GW, []);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('listTerminalRequests', () => {
    it.each([[''], ['not-a-uuid'], [undefined as unknown as string]])(
      'a missing or malformed location (%p) is 400 LOCATION_REQUIRED, not an empty list',
      async (locationId) => {
        const r = await refusal(service.listTerminalRequests('t1', locationId));
        expect(r).toEqual({
          status: 400,
          body: { code: 'LOCATION_REQUIRED', message: 'Izaberite lokal.' },
        });
        expect(db.select).not.toHaveBeenCalled();
      }
    );
  });

  describe('submitTerminalRequests', () => {
    it('refuses a gateway that has no location, honestly, before writing', async () => {
      const r = await refusal(
        service.submitTerminalRequests({ ...GW, locationId: null }, [
          {
            localRequestId: '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f',
            deviceType: 'pos',
            suggestedName: 'Kasa',
            verificationCode: '123456',
            expiresAt: new Date().toISOString(),
          },
        ])
      );
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('GATEWAY_NO_LOCATION');
      expect(db.insert).not.toHaveBeenCalled();
    });
  });
});

describe('terminal request DTOs', () => {
  const valid = {
    localRequestId: '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f',
    deviceType: 'kds',
    suggestedName: 'Kuhinjski ekran 2',
    verificationCode: '048217',
    expiresAt: new Date().toISOString(),
  };
  const errorsOf = async (cls: any, body: unknown) =>
    (await validate(plainToInstance(cls, body) as object)).map((e) => e.property);

  it('accepts a well-formed request', async () => {
    expect(await errorsOf(SubmitTerminalRequestDto, valid)).toEqual([]);
    expect(await errorsOf(SubmitTerminalRequestsDto, { requests: [valid] })).toEqual([]);
  });

  it.each([
    ['localRequestId', 'not-a-uuid'],
    ['deviceType', 'site_gateway'],
    ['suggestedName', 'x'.repeat(61)],
    ['verificationCode', '12345'],
    ['verificationCode', '12345a'],
    ['expiresAt', 'tomorrow'],
  ])('refuses %s = %p', async (field, value) => {
    expect(await errorsOf(SubmitTerminalRequestDto, { ...valid, [field]: value })).toEqual([field]);
  });

  it('validates each nested request', async () => {
    expect(
      await errorsOf(SubmitTerminalRequestsDto, { requests: [{ ...valid, verificationCode: '1' }] })
    ).toEqual(['requests']);
  });

  it('approve needs a name of at most 60 characters and an optional station uuid', async () => {
    expect(await errorsOf(ApproveTerminalRequestDto, { name: 'Kasa' })).toEqual([]);
    expect(await errorsOf(ApproveTerminalRequestDto, { name: 'x'.repeat(61) })).toEqual(['name']);
    expect(await errorsOf(ApproveTerminalRequestDto, {})).toEqual(['name']);
    expect(
      await errorsOf(ApproveTerminalRequestDto, { name: 'E', kitchenStationId: 'station-1' })
    ).toEqual(['kitchenStationId']);
  });

  it('acknowledge takes uuids only', async () => {
    expect(
      await errorsOf(AcknowledgeTerminalDecisionsDto, { localRequestIds: [valid.localRequestId] })
    ).toEqual([]);
    expect(await errorsOf(AcknowledgeTerminalDecisionsDto, { localRequestIds: ['x'] })).toEqual([
      'localRequestIds',
    ]);
  });

  it('a could-not-apply report takes uuids and one of the two reasons', async () => {
    const ok = { localRequestId: valid.localRequestId, reason: 'not_applied' };
    expect(await errorsOf(ReportUnappliedTerminalDecisionsDto, { reports: [ok] })).toEqual([]);
    expect(
      await errorsOf(ReportUnappliedTerminalDecisionsDto, { reports: [{ ...ok, reason: 'lost' }] })
    ).toEqual([]);
    for (const bad of [{ ...ok, reason: 'approved' }, { ...ok, localRequestId: 'x' }, {}]) {
      expect(await errorsOf(ReportUnappliedTerminalDecisionsDto, { reports: [bad] })).toEqual([
        'reports',
      ]);
    }
    expect(await errorsOf(ReportUnappliedTerminalDecisionsDto, {})).toEqual(['reports']);
  });

  it('an offline-paired report takes an optional approver uuid and keeps the 150 name cap of the heartbeat', async () => {
    const ok = { deviceType: 'pos', name: 'x'.repeat(150) };
    expect(await errorsOf(OfflinePairedDto, ok)).toEqual([]);
    expect(
      await errorsOf(OfflinePairedDto, { ...ok, approvedByEmployeeId: valid.localRequestId })
    ).toEqual([]);
    expect(await errorsOf(OfflinePairedDto, { ...ok, approvedByEmployeeId: 'emp-1' })).toEqual([
      'approvedByEmployeeId',
    ]);
    expect(await errorsOf(OfflinePairedDto, { ...ok, name: 'x'.repeat(151) })).toEqual(['name']);
  });

  it('withdraw takes one uuid', async () => {
    expect(
      await errorsOf(WithdrawTerminalRequestDto, { localRequestId: valid.localRequestId })
    ).toEqual([]);
    expect(await errorsOf(WithdrawTerminalRequestDto, { localRequestId: 'x' })).toEqual([
      'localRequestId',
    ]);
  });
});

describe('DeviceController — terminal request routes', () => {
  function makeController() {
    const service = {
      submitTerminalRequests: jest.fn().mockResolvedValue({ accepted: [] }),
      gatewayDecisions: jest.fn().mockResolvedValue([]),
      acknowledgeDecisions: jest.fn().mockResolvedValue(undefined),
      listTerminalRequests: jest.fn().mockResolvedValue([]),
      approveTerminalRequest: jest.fn().mockResolvedValue({ terminalDeviceId: 'd' }),
      rejectTerminalRequest: jest.fn().mockResolvedValue({ status: 'rejected' }),
      withdrawTerminalRequest: jest.fn().mockResolvedValue({ status: 'withdrawn' }),
      reportUnappliedDecisions: jest.fn().mockResolvedValue({ unapplied: [] }),
    };
    return {
      service,
      controller: new DeviceController(service as any, {} as any, {} as any, {} as any),
    };
  }

  it('gateway routes take the gateway from the guard, never from the body', async () => {
    const { service, controller } = makeController();
    const request = { gateway: GW };
    await controller.submitTerminalRequests({ requests: [] } as any, request);
    await controller.terminalDecisions(request);
    await controller.acknowledgeTerminalDecisions({ localRequestIds: ['l'] } as any, request);
    await controller.withdrawTerminalRequest({ localRequestId: 'w' } as any, request);
    expect(service.withdrawTerminalRequest).toHaveBeenCalledWith(GW, 'w');
    const reports = [{ localRequestId: 'u', reason: 'lost' }];
    await controller.reportUnappliedTerminalDecisions({ reports } as any, request);
    expect(service.reportUnappliedDecisions).toHaveBeenCalledWith(GW, reports);
    expect(service.submitTerminalRequests).toHaveBeenCalledWith(GW, []);
    expect(service.gatewayDecisions).toHaveBeenCalledWith(GW);
    expect(service.acknowledgeDecisions).toHaveBeenCalledWith(GW, ['l']);
  });

  it('admin routes take the tenant and employee from the authenticated request', async () => {
    const { service, controller } = makeController();
    const request = { tenantId: 'tenant-a', employeeId: 'emp-1' };
    await controller.listTerminalRequests('loc-1', request);
    await controller.approveTerminalRequest(REQ, { name: 'K' } as any, request);
    await controller.rejectTerminalRequest(REQ, request);
    expect(service.listTerminalRequests).toHaveBeenCalledWith('tenant-a', 'loc-1');
    expect(service.approveTerminalRequest).toHaveBeenCalledWith(
      'tenant-a',
      REQ,
      { name: 'K' },
      'emp-1'
    );
    expect(service.rejectTerminalRequest).toHaveBeenCalledWith('tenant-a', REQ, 'emp-1');
  });

  const proto = DeviceController.prototype as any;

  it.each([
    'submitTerminalRequests',
    'terminalDecisions',
    'acknowledgeTerminalDecisions',
    'reportUnappliedTerminalDecisions',
    'withdrawTerminalRequest',
  ])(
    '%s is gateway-authenticated and throttled 120/min per gateway, guard order fixed',
    (handler) => {
      expect(Reflect.getMetadata('__guards__', proto[handler])).toEqual([
        GatewayDeviceAuthGuard,
        PrincipalThrottleGuard,
      ]);
      expect(Reflect.getMetadata(PRINCIPAL_THROTTLE_KEY, proto[handler])).toEqual({
        principal: 'gateway',
        limit: 120,
        ttl: 60_000,
      });
    }
  );

  it.each(['listTerminalRequests', 'approveTerminalRequest', 'rejectTerminalRequest'])(
    '%s requires settings.manage',
    (handler) => {
      expect(Reflect.getMetadata(PERMISSION_KEY, proto[handler])).toBe('settings.manage');
    }
  );
});
