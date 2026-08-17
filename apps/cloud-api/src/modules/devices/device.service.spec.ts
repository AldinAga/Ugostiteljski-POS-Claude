import { DeviceService } from './device.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}

describe('DeviceService', () => {
  let db: any;
  let service: DeviceService;

  function makeDb(overrides: Partial<any> = {}) {
    const base: any = {
      insert: jest.fn(),
      update: jest.fn(),
      select: jest.fn(),
      ...overrides,
    };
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
        service.generatePairingCode({ tenantId: 't1', locationId: 'loc-other', deviceType: 'pos' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('creates a pairing code row and returns the plaintext code once', async () => {
      const insertedRow = {
        id: 'pc-1',
        tenantId: 't1',
        locationId: null,
        deviceType: 'pos',
        codeHash: 'irrelevant',
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([insertedRow]));

      const result = await service.generatePairingCode({ tenantId: 't1', deviceType: 'pos' });

      expect(result.pairingCodeId).toBe('pc-1');
      expect(typeof result.code).toBe('string');
      expect(result.code).toHaveLength(10);
      expect(result.deviceType).toBe('pos');
      expect(result.expiresAt).toBeInstanceOf(Date);
    });

    it('does not query locations when locationId is omitted', async () => {
      db.insert.mockReturnValueOnce(
        makeInsertReturning([{ id: 'pc-1', deviceType: 'kds', expiresAt: new Date() }]),
      );
      await service.generatePairingCode({ tenantId: 't1', deviceType: 'kds' });
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('redeemPairingCode', () => {
    it('rejects an unknown code', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(
        service.redeemPairingCode({ code: 'NOPE', name: 'POS 1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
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
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1' }),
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
        service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1' }),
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
      db.update.mockReturnValue({ set: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })) });

      const result = await service.redeemPairingCode({ code: 'ABCDEFGHJK', name: 'POS 1' });

      expect(result.deviceId).toBe('dev-1');
      expect(typeof result.credential).toBe('string');
      expect(result.credential.length).toBeGreaterThan(32);
      expect(result.device).not.toHaveProperty('credentialHash');
      expect(db.update).toHaveBeenCalled();
    });
  });

  describe('revoke', () => {
    it('throws NotFoundException when the device does not exist', async () => {
      db.select.mockReturnValue({
        from: () => ({ where: () => ({ limit: jest.fn().mockResolvedValue([]) }) }),
      });

      await expect(service.revoke('missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is idempotent when the device is already revoked', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([{ id: 'dev-1', status: 'revoked', credentialHash: 'x' }]),
          }),
        }),
      });

      const result = await service.revoke('dev-1');
      expect(result.status).toBe('revoked');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('revokes an active device', async () => {
      db.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: jest.fn().mockResolvedValue([{ id: 'dev-1', status: 'active', credentialHash: 'x' }]),
          }),
        }),
      });
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({
            returning: jest.fn().mockResolvedValue([
              { id: 'dev-1', status: 'revoked', revokedAt: new Date(), credentialHash: 'x' },
            ]),
          })),
        })),
      });

      const result = await service.revoke('dev-1');
      expect(result.status).toBe('revoked');
      expect(result).not.toHaveProperty('credentialHash');
    });
  });
});
