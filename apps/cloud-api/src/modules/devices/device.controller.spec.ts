import * as crypto from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { DeviceController } from './device.controller';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * Cross-tenant IDOR fix (CRITICAL): PermissionGuard's @RequirePermission('settings.manage')
 * on POST /devices/pairing-codes only checks the caller's OWN permission within
 * request.tenantId — it does not verify a body-supplied tenantId. Before this fix,
 * DeviceController.generatePairingCode forwarded the raw request body straight to
 * DeviceService.generatePairingCode, so a caller authorized in Tenant A could pass
 * `{ tenantId: <Tenant B> }` in the body and mint a valid pairing code for Tenant B
 * (later redeemable via the public POST /devices/pairing-codes/redeem to register a
 * rogue device inside Tenant B). These tests prove the controller now always
 * overrides the body's tenantId with the authenticated request.tenantId, and that
 * revoke/findById thread the same authenticated tenant through to the service layer
 * (the HIGH findings for those two routes).
 */
describe('DeviceController — tenant-scoping (IDOR fixes)', () => {
  function makeService() {
    return {
      generatePairingCode: jest
        .fn()
        .mockResolvedValue({ pairingCodeId: 'pc-1', code: 'ABCDEFGHJK' }),
      redeemPairingCode: jest.fn(),
      heartbeat: jest.fn(),
      revoke: jest.fn().mockResolvedValue({ id: 'dev-1', status: 'revoked' }),
      findAll: jest.fn(),
      findByTenant: jest.fn(),
      findByIdPublic: jest.fn().mockResolvedValue({ id: 'dev-1', status: 'active' }),
    };
  }

  describe('generatePairingCode', () => {
    it('overrides a body-supplied tenantId with the authenticated request.tenantId (same-tenant call still works)', async () => {
      const deviceService = makeService();
      const controller = new DeviceController(
        deviceService as any,
        {} as any,
        {} as any,
        {} as any
      );
      const request = { tenantId: 'tenant-a', employeeId: 'emp-1' };

      await controller.generatePairingCode(
        { tenantId: 'tenant-a', deviceType: 'pos' } as any,
        request
      );

      expect(deviceService.generatePairingCode).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-a', deviceType: 'pos' }),
        'emp-1'
      );
    });

    it('rejects a cross-tenant body tenantId: the pairing code is generated for the CALLER tenant, not the body tenant', async () => {
      const deviceService = makeService();
      const controller = new DeviceController(
        deviceService as any,
        {} as any,
        {} as any,
        {} as any
      );
      const request = { tenantId: 'tenant-a', employeeId: 'emp-1' };

      // Attacker authorized in tenant-a tries to smuggle tenant-b into the body.
      await controller.generatePairingCode(
        { tenantId: 'tenant-b', deviceType: 'pos' } as any,
        request
      );

      const [dataArg] = deviceService.generatePairingCode.mock.calls[0];
      expect(dataArg.tenantId).toBe('tenant-a');
      expect(dataArg.tenantId).not.toBe('tenant-b');
    });
  });

  describe('revoke', () => {
    it('threads request.tenantId into DeviceService.revoke', async () => {
      const deviceService = makeService();
      const controller = new DeviceController(
        deviceService as any,
        {} as any,
        {} as any,
        {} as any
      );
      const request = { tenantId: 'tenant-a' };

      await controller.revoke('dev-1', request);

      expect(deviceService.revoke).toHaveBeenCalledWith('dev-1', 'tenant-a');
    });
  });

  describe('replaceGateway ("Zameni gateway")', () => {
    it('threads request.tenantId into DeviceService.replaceGateway and needs settings.manage', async () => {
      const deviceService = {
        ...makeService(),
        replaceGateway: jest.fn().mockResolvedValue({ revokedGatewayIds: ['gw-1'] }),
      };
      const controller = new DeviceController(
        deviceService as any,
        {} as any,
        {} as any,
        {} as any
      );

      await controller.replaceGateway('gw-1', { tenantId: 'tenant-a' });

      expect(deviceService.replaceGateway).toHaveBeenCalledWith('gw-1', 'tenant-a');
      expect(
        Reflect.getMetadata(PERMISSION_KEY, DeviceController.prototype.replaceGateway)
      ).toEqual(Reflect.getMetadata(PERMISSION_KEY, DeviceController.prototype.revoke));
      expect(Reflect.getMetadata(PERMISSION_KEY, DeviceController.prototype.revoke)).toBeDefined();
    });
  });

  describe('findById', () => {
    it('threads request.tenantId into DeviceService.findByIdPublic', async () => {
      const deviceService = makeService();
      const controller = new DeviceController(
        deviceService as any,
        {} as any,
        {} as any,
        {} as any
      );
      const request = { tenantId: 'tenant-a' };

      await controller.findById('dev-1', request);

      expect(deviceService.findByIdPublic).toHaveBeenCalledWith('dev-1', 'tenant-a');
    });
  });
});

describe('DeviceController — GET /devices/trust-keys', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privateB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const publicB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const make = (values: Record<string, string>) =>
    new DeviceController(
      {} as any,
      { get: (k: string) => values[k] } as any,
      new Ed25519Service(),
      {} as any
    );

  it('returns the public half of the employee assertion key with its id, never the private key', () => {
    const body = make({
      'employeeAssertion.privateKey': privateB64,
      'employeeAssertion.keyId': 'ea-1',
    }).trustKeys();
    expect(body).toEqual({ employeeAssertion: { keyId: 'ea-1', publicKey: publicB64 } });
    expect(JSON.stringify(body)).not.toContain(privateB64);
  });

  it('answers 503 honestly when no assertion key is configured', () => {
    expect(() => make({}).trustKeys()).toThrow(ServiceUnavailableException);
  });
});
