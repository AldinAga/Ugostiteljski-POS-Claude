import { DeviceService } from './device.service';
import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { ParentLinkClient } from '../parent-link/parent-link.client';
import { ParentRequestError, ParentUnavailableError } from '../parent-link/parent-link.errors';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}

describe('DeviceService', () => {
  let db: any;
  let service: DeviceService;

  function makeDb(overrides: Partial<any> = {}) {
    const base: any = {
      // Tests queue the inserts they care about with mockReturnValueOnce; any later one (the
      // audit entry generatePairingCode and redeem write) is accepted and returns no rows.
      insert: jest.fn(() => makeInsertReturning([])),
      update: jest.fn(),
      select: jest.fn(),
      ...overrides,
    };
    // Mirrors the OrderService unit-test convention (order.service.spec.ts): `transaction`
    // just invokes the callback with the same mocked db, so tests can set up
    // db.select/insert/update exactly as before without a separate tx double.
    base.transaction = jest.fn().mockImplementation((cb: any) => cb(base));
    return base;
  }

  beforeEach(() => {
    db = makeDb();
    service = new DeviceService(db);
  });

  describe('generatePairingCode', () => {
    it('rejects a locationId that does not belong to tenantId', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(
        service.generatePairingCode({
          tenantId: 't1',
          locationId: 'loc-other',
          deviceType: 'backoffice_terminal',
        })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('creates a pairing code row and returns the plaintext code once', async () => {
      const insertedRow = {
        id: 'pc-1',
        tenantId: 't1',
        locationId: null,
        deviceType: 'backoffice_terminal',
        codeHash: 'irrelevant',
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([insertedRow]));

      const result = await service.generatePairingCode({
        tenantId: 't1',
        deviceType: 'backoffice_terminal',
      });

      expect(result.pairingCodeId).toBe('pc-1');
      expect(typeof result.code).toBe('string');
      expect(result.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      expect(result.displayCode).toBe(`${result.code.slice(0, 4)} ${result.code.slice(4)}`);
      expect(result.deviceType).toBe('backoffice_terminal');
      expect(result.expiresAt).toBeInstanceOf(Date);
    });

    // Tills and kitchen screens are added by approving the request they send through their
    // gateway; a typed code for one is refused outright, whatever else the body names, and before
    // anything is read or written (real SQL: test/postgres/terminal-grants.postgres.spec.ts).
    it.each(['pos', 'kds'] as const)(
      'refuses a %s code with 400 USE_DEVICE_APPROVAL before touching the database',
      async (deviceType) => {
        const err: any = await service
          .generatePairingCode({
            tenantId: 't1',
            locationId: 'loc-1',
            deviceType,
            gatewayDeviceId: 'gw-1',
          })
          .then(
            () => null,
            (e) => e
          );
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getStatus()).toBe(400);
        expect(err.getResponse()).toMatchObject({ code: 'USE_DEVICE_APPROVAL' });
        expect(db.select).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
      }
    );

    it('refuses a kitchen station on any code: only an approval binds a screen to a station', async () => {
      await expect(
        service.generatePairingCode({
          tenantId: 't1',
          deviceType: 'backoffice_terminal',
          kitchenStationId: 'st-1',
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a gateway id on a type that has no gateway', async () => {
      await expect(
        service.generatePairingCode({
          tenantId: 't1',
          deviceType: 'owner_mobile',
          gatewayDeviceId: 'gw-1',
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it.each([undefined, null, '', '   '])(
      'refuses a site_gateway code without a location (%p) with 400, before reading or writing',
      async (locationId) => {
        await expect(
          service.generatePairingCode({
            tenantId: 't1',
            deviceType: 'site_gateway',
            locationId: locationId as any,
          })
        ).rejects.toMatchObject({ status: 400 });
        expect(db.select).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
      }
    );

    it('still checks the location of a site_gateway code against the tenant', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });
      await expect(
        service.generatePairingCode({
          tenantId: 't1',
          deviceType: 'site_gateway',
          locationId: 'loc-other',
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('does not query locations when locationId is omitted', async () => {
      db.insert.mockReturnValueOnce(
        makeInsertReturning([{ id: 'pc-1', deviceType: 'kds', expiresAt: new Date() }])
      );
      await service.generatePairingCode({ tenantId: 't1', deviceType: 'print_agent' });
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('redeemPairingCode', () => {
    it('rejects an unknown code', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(
        service.redeemPairingCode({ code: 'NOPE', name: 'POS 1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('looks the code up by the hash of its normalized form', async () => {
      const where = jest.fn(() => ({ limit: jest.fn().mockResolvedValue([]) }));
      db.select.mockReturnValue({ from: () => ({ where }) });

      await expect(
        service.redeemPairingCode({ code: ' k7qm-3xpa ', name: 'POS 1' })
      ).rejects.toBeInstanceOf(BadRequestException);

      const params = JSON.stringify((where.mock.calls[0] as unknown[])[0], (k, v) =>
        k === 'table' || k === 'column' ? undefined : v
      );
      expect(params).toContain(sha256Hex('K7QM3XPA'));
    });

    it('rejects an already-redeemed code', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 't1',
                locationId: null,
                deviceType: 'pos',
                redeemedAt: new Date(),
                expiresAt: new Date(Date.now() + 10000),
              },
            ]),
          }),
        }),
      });

      await expect(
        service.redeemPairingCode({ code: 'ABCDEFGH', name: 'POS 1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an expired code', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 't1',
                locationId: null,
                deviceType: 'pos',
                redeemedAt: null,
                expiresAt: new Date(Date.now() - 1000),
              },
            ]),
          }),
        }),
      });

      await expect(
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('creates a device and returns a plaintext credential once, on a valid code', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 't1',
                locationId: 'loc-1',
                deviceType: 'pos',
                redeemedAt: null,
                expiresAt: new Date(Date.now() + 10000),
              },
            ]),
          }),
        }),
      });

      const deviceRow = {
        id: 'dev-1',
        tenantId: 't1',
        locationId: 'loc-1',
        deviceType: 'pos',
        name: 'POS 1',
        credentialHash: 'hashed',
        status: 'active',
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([deviceRow]));
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'pc-1' }]) })),
        })),
      });

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1' });

      expect(result.deviceId).toBe('dev-1');
      expect(typeof result.credential).toBe('string');
      expect(result.credential.length).toBeGreaterThan(32);
      expect(result.device).not.toHaveProperty('credentialHash');
      expect(db.update).toHaveBeenCalled();
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it('TOCTOU: rejects and does not return a device when the conditional claim UPDATE loses the race (0 rows matched)', async () => {
      // Simulates two concurrent redemptions of the same one-time code: both read
      // pairingCode.redeemedAt === null and pass the initial check, but only one
      // can win the atomic `WHERE id = ? AND redeemedAt IS NULL` claim. The loser
      // must see its claim UPDATE return zero rows and reject instead of also
      // returning a freshly-minted device/credential.
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 't1',
                locationId: 'loc-1',
                deviceType: 'pos',
                redeemedAt: null,
                expiresAt: new Date(Date.now() + 10000),
              },
            ]),
          }),
        }),
      });

      db.insert.mockReturnValue(
        makeInsertReturning([{ id: 'dev-loser', tenantId: 't1', credentialHash: 'x' }])
      );
      // The claim UPDATE matches zero rows — the other concurrent redemption won.
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
        })),
      });

      await expect(
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1 (loser)' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('TOCTOU: a simulated concurrent double-redemption of the same code creates exactly ONE device', async () => {
      // First call's claim UPDATE succeeds (still unredeemed); second call's claim
      // UPDATE loses the race (redeemedAt is no longer null). Only the winner's
      // device insert should be treated as the "real" registered device.
      const pairingRow = {
        id: 'pc-1',
        tenantId: 't1',
        locationId: 'loc-1',
        deviceType: 'pos',
        redeemedAt: null,
        expiresAt: new Date(Date.now() + 10000),
      };
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([pairingRow]) }) }),
      });

      let insertCount = 0;
      db.insert.mockImplementation(() =>
        makeInsertReturning([{ id: `dev-${++insertCount}`, tenantId: 't1', credentialHash: 'x' }])
      );

      let updateAttempt = 0;
      db.update.mockImplementation(() => ({
        set: jest.fn(() => ({
          where: jest.fn(() => ({
            // First attempt "wins" the atomic claim; every subsequent (concurrent)
            // attempt loses it — exactly what `WHERE redeemedAt IS NULL` enforces.
            returning: jest.fn().mockResolvedValue(++updateAttempt === 1 ? [{ id: 'pc-1' }] : []),
          })),
        })),
      }));

      const [winner, loserResult] = await Promise.allSettled([
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS A' }),
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS B' }),
      ]);

      const fulfilled = [winner, loserResult].filter((r) => r.status === 'fulfilled');
      const rejected = [winner, loserResult].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestException);
    });
  });

  // Phase 2 Task 10: a site gateway is an on-prem installation of Centralni admin. Redeeming its
  // pairing code also asks the parent for an installation activation code, which the gateway
  // then activates itself with. The device pairing never depends on the parent being up.
  describe('redeemPairingCode — site gateway activation code', () => {
    function arrangeRedeem(deviceType: string) {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 'client-1',
                locationId: 'loc-1',
                deviceType,
                redeemedAt: null,
                expiresAt: new Date(Date.now() + 10000),
              },
            ]),
          }),
        }),
      });
      db.insert.mockReturnValueOnce(
        makeInsertReturning([
          {
            id: 'dev-1',
            tenantId: 'client-1',
            locationId: 'loc-1',
            deviceType,
            name: 'Gateway sala',
            credentialHash: 'hashed',
            status: 'active',
          },
        ])
      );
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'pc-1' }]) })),
        })),
      });
    }

    function parent(requestInstallation: jest.Mock) {
      return { requestInstallation } as unknown as ParentLinkClient;
    }

    it('returns the activation code the parent issued for this tenant (= client id)', async () => {
      const requestInstallation = jest.fn().mockResolvedValue({
        installationId: 'inst-1',
        activationCode: 'AKT7Q2M9XP',
        activationCodeExpiresAt: '2026-10-16T10:00:00.000Z',
      });
      service = new DeviceService(db, parent(requestInstallation));
      arrangeRedeem('site_gateway');

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      expect(requestInstallation).toHaveBeenCalledWith('client-1', 'Gateway sala');
      expect(result).toMatchObject({
        deviceId: 'dev-1',
        activationCode: 'AKT7Q2M9XP',
        activationCodeExpiresAt: '2026-10-16T10:00:00.000Z',
      });
      expect(result).not.toHaveProperty('activationCodeError');
    });

    it('still pairs the gateway, with an honest Serbian reason, when the parent is down', async () => {
      const requestInstallation = jest
        .fn()
        .mockRejectedValue(new ParentUnavailableError('Centralni admin nije dostupan (TypeError)'));
      service = new DeviceService(db, parent(requestInstallation));
      arrangeRedeem('site_gateway');

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      expect(result.deviceId).toBe('dev-1');
      expect(typeof result.credential).toBe('string');
      expect(result).not.toHaveProperty('activationCode');
      expect(result.activationCodeError).toMatch(/Centralni admin.*nije dostupan/);
    });

    it('passes a refusal from the parent through in Serbian, without a code', async () => {
      const requestInstallation = jest
        .fn()
        .mockRejectedValue(
          new ParentRequestError('subscription_not_live', 409, 'Pretplata nije aktivna.')
        );
      service = new DeviceService(db, parent(requestInstallation));
      arrangeRedeem('site_gateway');

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      expect(result).not.toHaveProperty('activationCode');
      expect(result.activationCodeError).toMatch(/Pretplata nije aktivna/);
    });

    it('says so when the link to the parent is not configured at all', async () => {
      service = new DeviceService(db, null);
      arrangeRedeem('site_gateway');

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      expect(result.deviceId).toBe('dev-1');
      expect(result.activationCodeError).toMatch(/CENTRAL_ADMIN_URL/);
    });

    // The gateway's own page names the restaurant it joined. It is read after the commit, under the
    // tenant of the row the claim just wrote, and never added to toPublicDevice (a sync mapper
    // shared by findAll / findByIdPublic / revoke).
    it('redeem response carries the restaurant name', async () => {
      service = new DeviceService(db, parent(jest.fn().mockResolvedValue({ activationCode: 'A' })));
      arrangeRedeem('site_gateway');
      const pairingRow = {
        id: 'pc-1',
        tenantId: 'client-1',
        locationId: 'loc-1',
        deviceType: 'site_gateway',
        redeemedAt: null,
        expiresAt: new Date(Date.now() + 10000),
      };
      db.select
        .mockReset()
        .mockReturnValueOnce({
          from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([pairingRow]) }) }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({ limit: jest.fn().mockResolvedValue([{ name: 'Kafana Centar' }]) }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({ limit: jest.fn().mockResolvedValue([{ name: 'Sala' }]) }),
          }),
        });

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      // The tenant-scoped predicates are proven against real SQL in
      // test/postgres/locate.postgres.spec.ts; this pins the shape of the answer.
      expect(result.restaurantName).toBe('Kafana Centar');
      expect(result.locationName).toBe('Sala');
      expect(result.device).not.toHaveProperty('restaurantName');
    });

    it('still pairs, with no name, when the tenant name cannot be read', async () => {
      service = new DeviceService(db, parent(jest.fn().mockResolvedValue({ activationCode: 'A' })));
      arrangeRedeem('site_gateway');
      const pairingRow = {
        id: 'pc-1',
        tenantId: 'client-1',
        locationId: 'loc-1',
        deviceType: 'site_gateway',
        redeemedAt: null,
        expiresAt: new Date(Date.now() + 10000),
      };
      db.select
        .mockReset()
        .mockReturnValueOnce({
          from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([pairingRow]) }) }),
        })
        .mockReturnValueOnce({
          from: () => ({ where: () => ({ limit: jest.fn().mockRejectedValue(new Error('db')) }) }),
        });

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' });

      expect(result.deviceId).toBe('dev-1');
      expect(result.restaurantName).toBeNull();
      expect(result.locationName).toBeNull();
    });

    it('does not ask the parent for a till or a kitchen screen', async () => {
      const requestInstallation = jest.fn();
      service = new DeviceService(db, parent(requestInstallation));
      arrangeRedeem('pos');

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Kasa 1' });

      expect(requestInstallation).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('activationCode');
      expect(result).not.toHaveProperty('activationCodeError');
    });

    it('asks the parent only after the pairing committed, never for a lost race', async () => {
      const requestInstallation = jest.fn();
      service = new DeviceService(db, parent(requestInstallation));
      arrangeRedeem('site_gateway');
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
        })),
      });

      await expect(
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'Gateway sala' })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(requestInstallation).not.toHaveBeenCalled();
    });
  });

  // A grant once issued for a gateway's till must never mint a credentialed device here. The predicate sits in the
  // claiming UPDATE and is proven against real SQL in
  // test/postgres/gateway-grant-redeem.postgres.spec.ts; this pins the honest refusal.
  describe('redeemPairingCode — gateway-issued grants', () => {
    it('answers a gateway-bound grant exactly like an unknown code and returns no device', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([
              {
                id: 'pc-1',
                tenantId: 't1',
                locationId: 'loc-1',
                deviceType: 'pos',
                authorityDeviceId: 'gw-1',
                redeemedAt: null,
                expiresAt: new Date(Date.now() + 10000),
              },
            ]),
          }),
        }),
      });
      db.insert.mockReturnValue(makeInsertReturning([{ id: 'dev-x', tenantId: 't1' }]));
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
        })),
      });

      const err: any = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'X' }).then(
        () => null,
        (e) => e
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe('Invalid pairing code');
    });
  });

  describe('authenticateGateway', () => {
    const credential = 'gateway-credential';
    const gw = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: 't1',
      locationId: 'loc-1',
      deviceType: 'site_gateway',
      status: 'active',
      credentialHash: sha256Hex(credential),
    };
    const found = (row: any) =>
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({ limit: jest.fn().mockResolvedValue(row ? [row] : []) }),
        }),
      });
    const uniform = new UnauthorizedException('Invalid device credential');

    it('returns the gateway identity for an active gateway with the right credential', async () => {
      found(gw);
      await expect(service.authenticateGateway(gw.id, credential)).resolves.toEqual({
        id: gw.id,
        tenantId: 't1',
        locationId: 'loc-1',
      });
    });

    it.each([
      ['unknown device', null],
      ['revoked gateway', { ...gw, status: 'revoked' }],
      ['credential-less device', { ...gw, credentialHash: null }],
      ['device that is not a gateway', { ...gw, deviceType: 'pos' }],
    ])('answers the uniform 401 for a %s', async (_label, row) => {
      found(row);
      await expect(service.authenticateGateway(gw.id, credential)).rejects.toThrow(uniform);
    });

    it('answers the uniform 401 for a wrong credential and for malformed input', async () => {
      found(gw);
      await expect(service.authenticateGateway(gw.id, 'wrong')).rejects.toThrow(uniform);
      await expect(service.authenticateGateway(gw.id, undefined)).rejects.toThrow(uniform);
      await expect(service.authenticateGateway('not-a-uuid', credential)).rejects.toThrow(uniform);
      await expect(service.authenticateGateway(undefined, credential)).rejects.toThrow(uniform);
    });
  });

  describe('heartbeat', () => {
    const plaintextCredential = 'super-secret-device-credential';
    const credentialHash = sha256Hex(plaintextCredential);

    it('heartbeat rejects a terminal row with a null credential hash', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                { id: 'dev-t', status: 'active', credentialHash: null, parentDeviceId: 'gw-1' },
              ]),
          }),
        }),
      });

      // A TypeError from Buffer.from(null) would be a 500, and would tell a prober that the row
      // exists and is credential-less; the answer must be the same 401 as any other failure.
      await expect(service.heartbeat('dev-t', { credential: plaintextCredential })).rejects.toThrow(
        new UnauthorizedException('Invalid device credential')
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('throws the uniform 401 when the device does not exist', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(
        service.heartbeat('missing', { credential: plaintextCredential })
      ).rejects.toThrow(new UnauthorizedException('Invalid device credential'));
      expect(db.update).not.toHaveBeenCalled();
    });

    it('a revoked device with a valid credential gets DEVICE_REVOKED, a wrong credential gets the uniform 401 without a code', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([{ id: 'dev-1', status: 'revoked', credentialHash }]),
          }),
        }),
      });

      const revoked: any = await service
        .heartbeat('dev-1', { credential: plaintextCredential })
        .catch((e) => e);
      expect(revoked).toBeInstanceOf(UnauthorizedException);
      expect(revoked.getResponse()).toEqual({
        code: 'DEVICE_REVOKED',
        message: 'Device is revoked',
      });

      // Anyone who only knows the id must not learn that it is revoked.
      const wrong: any = await service
        .heartbeat('dev-1', { credential: 'not-the-credential' })
        .catch((e) => e);
      expect(wrong).toBeInstanceOf(UnauthorizedException);
      expect(wrong.getResponse()).toMatchObject({ message: 'Invalid device credential' });
      expect(wrong.getResponse().code).toBeUndefined();

      const viaChannel: any = await service
        .getUpdateChannel('dev-1', plaintextCredential)
        .catch((e) => e);
      expect(viaChannel.getResponse()).toEqual({
        code: 'DEVICE_REVOKED',
        message: 'Device is revoked',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException on a spoofed/wrong credential and does not update last_seen_at', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([{ id: 'dev-1', status: 'active', credentialHash }]),
          }),
        }),
      });

      await expect(
        service.heartbeat('dev-1', { credential: 'totally-wrong-credential' })
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('updates last_seen_at on a valid credential for an active device', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([{ id: 'dev-1', status: 'active', credentialHash }]),
          }),
        }),
      });
      const now = new Date();
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({
            returning: jest.fn().mockResolvedValue([{ id: 'dev-1', lastSeenAt: now }]),
          })),
        })),
      });

      const result = await service.heartbeat('dev-1', { credential: plaintextCredential });

      expect(result.deviceId).toBe('dev-1');
      expect(result.lastSeenAt).toBe(now);
      expect(result.nextHeartbeatSec).toBe(45);
      expect(result.revokedTerminalIds).toEqual([]);
      expect(db.update).toHaveBeenCalled();
    });
  });

  describe('getUpdateChannel', () => {
    const plaintextCredential = 'super-secret-device-credential';
    const credentialHash = sha256Hex(plaintextCredential);

    it('getUpdateChannel rejects a terminal row with a null credential hash', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                { id: 'dev-t', status: 'active', credentialHash: null, parentDeviceId: 'gw-1' },
              ]),
          }),
        }),
      });

      await expect(service.getUpdateChannel('dev-t', plaintextCredential)).rejects.toThrow(
        new UnauthorizedException('Invalid device credential')
      );
    });

    it('throws the uniform 401 when the device does not exist', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(service.getUpdateChannel('missing', plaintextCredential)).rejects.toThrow(
        new UnauthorizedException('Invalid device credential')
      );
    });

    it('throws UnauthorizedException on a spoofed credential', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                { id: 'dev-1', status: 'active', credentialHash, updateChannel: 'stable' },
              ]),
          }),
        }),
      });

      await expect(
        service.getUpdateChannel('dev-1', 'totally-wrong-credential')
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns the channel + latest known version for a valid credential', async () => {
      db.select
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: jest
                .fn()
                .mockResolvedValue([
                  { id: 'dev-1', status: 'active', credentialHash, updateChannel: 'pilot' },
                ]),
            }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: jest.fn().mockResolvedValue([{ latestVersion: '1.7.0' }]),
            }),
          }),
        });

      const result = await service.getUpdateChannel('dev-1', plaintextCredential);
      expect(result).toEqual({ channel: 'pilot', latestVersion: '1.7.0' });
    });

    it('returns null latestVersion when no reference row exists for the channel yet', async () => {
      db.select
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: jest
                .fn()
                .mockResolvedValue([
                  { id: 'dev-1', status: 'active', credentialHash, updateChannel: 'internal' },
                ]),
            }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: jest.fn().mockResolvedValue([]),
            }),
          }),
        });

      const result = await service.getUpdateChannel('dev-1', plaintextCredential);
      expect(result).toEqual({ channel: 'internal', latestVersion: null });
    });
  });

  describe('revoke', () => {
    // The tenant and "not yet revoked" predicates live inside the conditional UPDATE and are
    // proven against real SQL in test/postgres/location-status.postgres.spec.ts; these pin the
    // flow around it (what is answered when the claim returns a row, and when it returns none).
    const claimWith = (rows: any[]) =>
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })),
        })),
      });
    const readWith = (rows: any[]) =>
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue(rows) }) }),
      });

    it('throws NotFoundException when the claim matches nothing and the device is not there', async () => {
      claimWith([]);
      readWith([]);
      await expect(service.revoke('missing', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('revokes an active device and never returns its credential hash', async () => {
      claimWith([
        {
          id: 'dev-1',
          tenantId: 't1',
          deviceType: 'pos',
          status: 'revoked',
          revokedAt: new Date(),
          credentialHash: 'x',
        },
      ]);
      const result = await service.revoke('dev-1', 't1');
      expect(result.status).toBe('revoked');
      expect(result).not.toHaveProperty('credentialHash');
      // A terminal has no children: only the claim ran.
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('answers a second revoke with the already-revoked device and writes nothing more', async () => {
      claimWith([]);
      readWith([{ id: 'dev-1', status: 'revoked', deviceType: 'pos', credentialHash: 'x' }]);
      const result = await service.revoke('dev-1', 't1');
      expect(result.status).toBe('revoked');
      expect(db.update).toHaveBeenCalledTimes(1); // the failed claim only
    });

    it('a claimed gateway also revokes its terminals', async () => {
      claimWith([
        { id: 'gw-1', status: 'revoked', deviceType: 'site_gateway', credentialHash: 'x' },
      ]);
      await service.revoke('gw-1', 't1');
      expect(db.update).toHaveBeenCalledTimes(2);
    });
  });

  describe('findByIdPublic / findById (IDOR fix)', () => {
    it("returns the device when it belongs to the caller's own tenant", async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                { id: 'dev-1', tenantId: 't1', status: 'active', credentialHash: 'x' },
              ]),
          }),
        }),
      });

      const result = await service.findByIdPublic('dev-1', 't1');
      expect(result.id).toBe('dev-1');
      expect(result).not.toHaveProperty('credentialHash');
    });

    // Cross-tenant IDOR fix: GET /devices/:id previously had no @RequirePermission
    // AND no tenant filtering, so any authenticated employee of ANY tenant could
    // read another tenant's device details by id. DeviceController now threads
    // request.tenantId into findByIdPublic; a cross-tenant id must 404.
    it('throws NotFoundException when the device belongs to a DIFFERENT tenant', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }), // simulates tenantId predicate excluding the row
      });

      await expect(service.findByIdPublic('dev-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it("findById without a tenantId (e.g. heartbeat's device-credential-authenticated lookup) is unaffected", async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest
              .fn()
              .mockResolvedValue([
                { id: 'dev-1', tenantId: 't1', status: 'active', credentialHash: 'x' },
              ]),
          }),
        }),
      });

      const device = await service.findByIdForCredentialAuth('dev-1');
      expect(device?.id).toBe('dev-1');
    });
  });

  describe('getPairingCodeStatus', () => {
    const issued = new Date('2026-10-07T10:00:00Z');
    const redeemedAt = new Date('2026-10-07T10:02:00Z');

    function selectSequence(...results: Row[][]) {
      const limit = jest.fn();
      for (const r of results) limit.mockResolvedValueOnce(r);
      db.select.mockReturnValue({ from: () => ({ where: () => ({ limit }) }) });
    }

    function code(overrides: Row = {}): Row {
      return {
        id: 'pc-1',
        tenantId: 't1',
        locationId: 'loc-1',
        deviceType: 'site_gateway',
        expiresAt: new Date(issued.getTime() + 10 * 60_000),
        redeemedAt: null,
        redeemedDeviceId: null,
        ...overrides,
      };
    }

    it('404s a code the tenant does not own', async () => {
      selectSequence([]);
      await expect(service.getPairingCodeStatus('pc-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('reports an unredeemed code past its expiry as expired', async () => {
      selectSequence([code({ expiresAt: new Date(Date.now() - 1000) })]);
      const status = await service.getPairingCodeStatus('pc-1', 't1');
      expect(status).toMatchObject({ expired: true, redeemedAt: null, device: null });
      expect(status.heardFromSince).toBe(false);
    });

    it('does not count the redemption instant itself as the device being heard from', async () => {
      selectSequence(
        [code({ redeemedAt, redeemedDeviceId: 'dev-1' })],
        [
          {
            id: 'dev-1',
            name: 'Gateway',
            status: 'active',
            lastSeenAt: redeemedAt,
            credentialHash: 'x',
          },
        ]
      );
      const status = await service.getPairingCodeStatus('pc-1', 't1');
      expect(status.device).toMatchObject({ id: 'dev-1', name: 'Gateway' });
      expect(status.device).not.toHaveProperty('credentialHash');
      expect(status.heardFromSince).toBe(false);
      expect(status.expired).toBe(false);
    });

    it('reports a heartbeat after redemption as heard from', async () => {
      selectSequence(
        [code({ redeemedAt, redeemedDeviceId: 'dev-1' })],
        [
          {
            id: 'dev-1',
            name: 'Gateway',
            status: 'active',
            lastSeenAt: new Date(redeemedAt.getTime() + 45_000),
            credentialHash: 'x',
          },
        ]
      );
      expect((await service.getPairingCodeStatus('pc-1', 't1')).heardFromSince).toBe(true);
    });

    it('never reports a revoked device as heard from', async () => {
      selectSequence(
        [code({ redeemedAt, redeemedDeviceId: 'dev-1' })],
        [
          {
            id: 'dev-1',
            status: 'revoked',
            lastSeenAt: new Date(redeemedAt.getTime() + 45_000),
            credentialHash: 'x',
          },
        ]
      );
      expect((await service.getPairingCodeStatus('pc-1', 't1')).heardFromSince).toBe(false);
    });
  });
});
