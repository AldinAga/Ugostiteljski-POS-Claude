import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { SyncDeviceAuthGuard } from './sync-device-auth.guard';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '99999999-9999-4999-8999-999999999999';
const DEVICE_ID = 'device-gateway-1';
const CREDENTIAL = 'a'.repeat(64); // shape of a real 32-byte hex credential

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeContext(headers: Record<string, string | undefined>) {
  const request: any = { headers };
  return {
    request,
    ctx: {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext,
  };
}

function makeDeviceService(device: any) {
  return { findByIdForCredentialAuth: jest.fn().mockResolvedValue(device) } as any;
}

const activeDevice = {
  id: DEVICE_ID,
  tenantId: TENANT_A,
  locationId: 'loc-1',
  deviceType: 'site_gateway',
  status: 'active',
  credentialHash: sha256Hex(CREDENTIAL),
};

describe('SyncDeviceAuthGuard', () => {
  it('rejects a request with no credential headers at all (fail closed, no device lookup)', async () => {
    const deviceService = makeDeviceService(activeDevice);
    const guard = new SyncDeviceAuthGuard(deviceService);
    const { ctx } = makeContext({});

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(deviceService.findByIdForCredentialAuth).not.toHaveBeenCalled();
  });

  it.each(['pos', 'kds', 'backoffice_terminal', 'print_agent', 'owner_mobile'])(
    'refuses a %s device on its own valid credential with 403, and sets no tenant context',
    async (deviceType) => {
      const guard = new SyncDeviceAuthGuard(makeDeviceService({ ...activeDevice, deviceType }));
      const { ctx, request } = makeContext({
        'x-device-id': DEVICE_ID,
        'x-device-credential': CREDENTIAL,
      });

      await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
      expect(request.tenantId).toBeUndefined();
      expect(request.deviceId).toBeUndefined();
    }
  );

  it('rejects a device id with no credential', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx } = makeContext({ 'x-device-id': DEVICE_ID });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a credential with no device id', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx } = makeContext({ 'x-device-credential': CREDENTIAL });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an unknown device id', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(undefined));
    const { ctx } = makeContext({
      'x-device-id': 'no-such-device',
      'x-device-credential': CREDENTIAL,
    });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a wrong credential for a real device', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx } = makeContext({
      'x-device-id': DEVICE_ID,
      'x-device-credential': 'b'.repeat(64),
    });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects another device's (otherwise valid) credential", async () => {
    // The stored hash belongs to a different secret than the one presented — the
    // timing-safe compare must fail even though both are well-formed credentials.
    const guard = new SyncDeviceAuthGuard(
      makeDeviceService({ ...activeDevice, credentialHash: sha256Hex('c'.repeat(64)) })
    );
    const { ctx } = makeContext({ 'x-device-id': DEVICE_ID, 'x-device-credential': CREDENTIAL });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a revoked device even with its correct credential', async () => {
    const guard = new SyncDeviceAuthGuard(
      makeDeviceService({ ...activeDevice, status: 'revoked' })
    );
    const { ctx } = makeContext({ 'x-device-id': DEVICE_ID, 'x-device-credential': CREDENTIAL });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('accepts a valid credential and puts the DEVICE tenant on the request', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx, request } = makeContext({
      'x-device-id': DEVICE_ID,
      'x-device-credential': CREDENTIAL,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.tenantId).toBe(TENANT_A);
    expect(request.deviceId).toBe(DEVICE_ID);
  });

  it('ignores a caller-supplied x-tenant-id that matches, and never lets it define the tenant', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx, request } = makeContext({
      'x-device-id': DEVICE_ID,
      'x-device-credential': CREDENTIAL,
      'x-tenant-id': TENANT_A,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.tenantId).toBe(TENANT_A);
  });

  it('hard-rejects an x-tenant-id header claiming a different tenant than the authenticated device', async () => {
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    const { ctx, request } = makeContext({
      'x-device-id': DEVICE_ID,
      'x-device-credential': CREDENTIAL,
      'x-tenant-id': TENANT_B,
    });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ForbiddenException);
    // Not silently overridden to the device's tenant — the request never proceeds.
    expect(request.tenantId).toBeUndefined();
  });

  it('never logs the credential or its digest', async () => {
    const logs: string[] = [];
    const guard = new SyncDeviceAuthGuard(makeDeviceService(activeDevice));
    jest.spyOn((guard as any).logger, 'warn').mockImplementation((msg: any) => {
      logs.push(String(msg));
    });

    const { ctx } = makeContext({
      'x-device-id': DEVICE_ID,
      'x-device-credential': 'd'.repeat(64),
    });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);

    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain('d'.repeat(64));
      expect(line).not.toContain(sha256Hex('d'.repeat(64)));
      expect(line).not.toContain(activeDevice.credentialHash);
    }
  });
});
