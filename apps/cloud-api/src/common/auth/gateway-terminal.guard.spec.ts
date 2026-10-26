import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';
import { FakeDevicesDb, FakeDeviceRow } from '../../../test/helpers/fake-devices-db';
import {
  GatewayTerminalGuard,
  TERMINAL_AUTH_FAILURE_LIMIT,
  TERMINAL_AUTH_IP_CEILING,
  TERMINAL_REFUSED_CODE,
} from './gateway-terminal.guard';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

function row(over: Partial<FakeDeviceRow> & Pick<FakeDeviceRow, 'deviceType'>): FakeDeviceRow {
  return {
    id: randomUUID(),
    tenantId: 'tenant-1',
    locationId: 'loc-1',
    status: 'active',
    credentialHash: null,
    parentDeviceId: null,
    kitchenStationId: null,
    ...over,
  };
}

function contextFor(request: any) {
  const response = { header: jest.fn() };
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
  return { context, response };
}

const KDS_CREATED_AT = new Date('2026-10-26T08:00:00.000Z');

describe('GatewayTerminalGuard', () => {
  const credential = 'gw-secret';
  let db: FakeDevicesDb;
  let guard: GatewayTerminalGuard;
  let gateway: FakeDeviceRow;
  let kds: FakeDeviceRow;
  let pos: FakeDeviceRow;

  function req(
    over: { terminalId?: string | undefined; gatewayId?: string; credential?: string } = {}
  ) {
    const headers: Record<string, string> = {
      'x-device-id': over.gatewayId ?? gateway.id,
      'x-device-credential': over.credential ?? credential,
    };
    const terminalId = 'terminalId' in over ? over.terminalId : kds.id;
    if (terminalId !== undefined) headers['x-terminal-id'] = terminalId;
    return { headers, ip: '10.0.0.5' } as any;
  }

  beforeEach(() => {
    db = new FakeDevicesDb();
    guard = new GatewayTerminalGuard(db as any);
    gateway = row({ deviceType: 'site_gateway', credentialHash: sha(credential) });
    kds = row({
      deviceType: 'kds',
      parentDeviceId: gateway.id,
      kitchenStationId: 'station-1',
      createdAt: KDS_CREATED_AT,
    });
    pos = row({ deviceType: 'pos', parentDeviceId: gateway.id });
    db.rows.push(gateway, kds, pos);
  });

  it('leaves a request without x-terminal-id untouched, with no database work', async () => {
    const request = req({ terminalId: undefined });
    const { context } = contextFor(request);

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(request.gatewayTerminal).toBeUndefined();
    expect(request.tenantId).toBeUndefined();
    expect(db.selects).toBe(0);
  });

  it('authenticates a kds terminal and sets the tenant from the stored row', async () => {
    const request = req();
    request.headers['x-tenant-id'] = 'some-other-tenant';
    const { context } = contextFor(request);

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(request.gatewayTerminal).toEqual({
      gatewayId: gateway.id,
      terminalId: kds.id,
      terminalType: 'kds',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      kitchenStationId: 'station-1',
      // From the stored row: the PIN limiter decides from it whether the terminal is new.
      terminalCreatedAt: KDS_CREATED_AT,
    });
    expect(request.tenantId).toBe('tenant-1');
  });

  it('authenticates a pos terminal but leaves the tenant to the employee token', async () => {
    const request = req({ terminalId: pos.id });
    const { context } = contextFor(request);

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(request.gatewayTerminal).toMatchObject({ terminalType: 'pos', terminalId: pos.id });
    expect(request.tenantId).toBeUndefined();
  });

  const refused: Array<[string, () => any]> = [
    [
      'a terminal that is not a child of the presenting gateway',
      () => {
        const other = row({ deviceType: 'site_gateway', credentialHash: sha('x') });
        const theirs = row({ deviceType: 'kds', parentDeviceId: other.id });
        db.rows.push(other, theirs);
        return req({ terminalId: theirs.id });
      },
    ],
    [
      'a child of the gateway that belongs to another tenant',
      () => {
        const foreign = row({
          deviceType: 'kds',
          parentDeviceId: gateway.id,
          tenantId: 'tenant-2',
        });
        db.rows.push(foreign);
        return req({ terminalId: foreign.id });
      },
    ],
    [
      'a revoked terminal',
      () => {
        kds.status = 'revoked';
        return req();
      },
    ],
    [
      'a terminal of a revoked gateway',
      () => {
        gateway.status = 'revoked';
        return req();
      },
    ],
    ['a wrong gateway credential', () => req({ credential: 'nope' })],
    ['an unknown gateway id', () => req({ gatewayId: randomUUID() })],
    ['a terminal id that is not a uuid', () => req({ terminalId: 'not-a-uuid' })],
    ['a terminal id that names the gateway itself', () => req({ terminalId: gateway.id })],
    [
      'a terminal in another location than its gateway',
      () => {
        gateway.locationId = 'loc-9';
        return req();
      },
    ],
    [
      'a terminal with no location',
      () => {
        kds.locationId = null;
        return req();
      },
    ],
  ];

  const gatewayFailures = new Set([
    'a terminal of a revoked gateway',
    'a wrong gateway credential',
    'an unknown gateway id',
  ]);

  it.each(refused)('answers the one uniform 401 for %s', async (_name, build) => {
    const request = build();
    const { context } = contextFor(request);

    const error: any = await guard.canActivate(context).catch((e) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
    expect(error.getResponse()).toMatchObject({ message: 'Invalid device credential' });
    // Only a refused TERMINAL (the gateway authenticated) tells a till its identity is dead; a
    // failed GATEWAY credential is the plain uniform 401 with no code.
    if (gatewayFailures.has(_name)) {
      expect(error.getResponse()).not.toHaveProperty('code');
    } else {
      expect(error.getResponse()).toMatchObject({ code: TERMINAL_REFUSED_CODE });
    }
    expect(request.gatewayTerminal).toBeUndefined();
    expect(request.tenantId).toBeUndefined();
  });

  it('twenty failed terminal authentications from one IP answer 429 without a database lookup', async () => {
    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT; i++) {
      const { context } = contextFor(req({ credential: 'wrong' }));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    }
    const lookupsSoFar = db.selects;
    expect(lookupsSoFar).toBeGreaterThan(0);

    // Even a VALID request from that address is now refused, and no query is made for it.
    const { context, response } = contextFor(req());
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ThrottlerException);

    expect(db.selects).toBe(lookupsSoFar);
    expect(response.header).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });

  it('counts failures per IP: another address is not affected, and successes are not counted', async () => {
    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT - 1; i++) {
      await guard.canActivate(contextFor(req()).context);
    }
    // 19 successes from 10.0.0.5 left it unthrottled.
    await expect(guard.canActivate(contextFor(req()).context)).resolves.toBe(true);

    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT; i++) {
      const bad = req({ credential: 'wrong' });
      bad.ip = '10.0.0.99';
      await guard.canActivate(contextFor(bad).context).catch(() => undefined);
    }
    const good = req();
    good.ip = '10.0.0.5';
    await expect(guard.canActivate(contextFor(good).context)).resolves.toBe(true);
  });

  it('turns a database error into a 503 (never a 401) and does not count it against anyone', async () => {
    const real = db.select.bind(db);
    (db as any).select = () => {
      throw new Error('connection refused');
    };
    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT + 2; i++) {
      const error: any = await guard.canActivate(contextFor(req()).context).catch((e) => e);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error.getStatus()).toBe(503);
    }
    // An outage is not a guesser: once the database is back the same caller is let in.
    (db as any).select = real;
    await expect(guard.canActivate(contextFor(req()).context)).resolves.toBe(true);
  });

  it('a database error during the terminal lookup (after the gateway authenticated) is also a 503', async () => {
    const real = db.select.bind(db);
    let calls = 0;
    (db as any).select = (...args: unknown[]) => {
      calls += 1;
      if (calls > 1) throw new Error('connection reset');
      return (real as any)(...args);
    };
    const error: any = await guard.canActivate(contextFor(req()).context).catch((e) => e);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getResponse()).not.toHaveProperty('code', TERMINAL_REFUSED_CODE);
  });

  it('a replaced gateway that keeps polling does not starve a live gateway behind the same address', async () => {
    // G1 was replaced ("Zameni gateway") but is still switched on, so its kitchen screen keeps
    // polling with G1's dead credential. G2 is the new gateway, on the same NAT address.
    gateway.status = 'revoked';
    const g2Credential = 'gw2-secret';
    const g2 = row({ deviceType: 'site_gateway', credentialHash: sha(g2Credential) });
    const g2Kds = row({ deviceType: 'kds', parentDeviceId: g2.id });
    db.rows.push(g2, g2Kds);

    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT + 5; i++) {
      await guard.canActivate(contextFor(req()).context).catch(() => undefined);
    }
    // G1 itself is held off...
    await expect(guard.canActivate(contextFor(req()).context)).rejects.toBeInstanceOf(
      ThrottlerException
    );
    // ...and G2's terminal, from the very same address, is let in.
    const live = req({ gatewayId: g2.id, credential: g2Credential, terminalId: g2Kds.id });
    expect(live.ip).toBe('10.0.0.5');
    await expect(guard.canActivate(contextFor(live).context)).resolves.toBe(true);
    expect(live.gatewayTerminal).toMatchObject({ gatewayId: g2.id, terminalId: g2Kds.id });
  });

  it('one address is still capped across gateway ids, so rotating ids buys no extra guesses', async () => {
    expect(TERMINAL_AUTH_IP_CEILING).toBe(300);
    for (let i = 0; i < TERMINAL_AUTH_IP_CEILING; i++) {
      const guess = req({ gatewayId: randomUUID(), credential: 'wrong' });
      await guard.canActivate(contextFor(guess).context).catch(() => undefined);
    }
    const lookups = db.selects;
    // A gateway that never failed from here is refused too, with no lookup.
    await expect(guard.canActivate(contextFor(req()).context)).rejects.toBeInstanceOf(
      ThrottlerException
    );
    expect(db.selects).toBe(lookups);
    // Another address is not affected.
    const elsewhere = req();
    elsewhere.ip = '10.0.0.6';
    await expect(guard.canActivate(contextFor(elsewhere).context)).resolves.toBe(true);
  });

  it('a revoked terminal that keeps polling is refused alone: a valid sibling behind the same gateway still gets in', async () => {
    kds.status = 'revoked';
    for (let i = 0; i < TERMINAL_AUTH_FAILURE_LIMIT; i++) {
      await expect(guard.canActivate(contextFor(req()).context)).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    }
    // The revoked screen is now held off without a terminal lookup...
    const lookups = db.selects;
    await expect(guard.canActivate(contextFor(req()).context)).rejects.toBeInstanceOf(
      ThrottlerException
    );
    expect(db.selects).toBe(lookups + 1); // only the gateway check, never the terminal query

    // ...while its sibling, from the very same address and gateway, is unaffected.
    const request = req({ terminalId: pos.id });
    await expect(guard.canActivate(contextFor(request).context)).resolves.toBe(true);
    expect(request.gatewayTerminal).toMatchObject({ terminalId: pos.id });
  });
});
