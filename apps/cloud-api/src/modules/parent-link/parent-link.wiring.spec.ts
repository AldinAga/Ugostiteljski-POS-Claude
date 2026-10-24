import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { OwnerActivationService } from '../auth/owner-activation.service';
import { DeviceService } from '../devices/device.service';
import { HttpParentLinkClient, ParentLinkClient } from './parent-link.client';
import { ParentLinkModule } from './parent-link.module';
import { ParentSyncService } from './parent-sync.service';

/**
 * The other specs construct these services by hand, so they never exercise Nest's own
 * resolution. That is exactly where a defect hid: with emitDecoratorMetadata a union type
 * (`ParentLinkClient | null`) is emitted as `Object`, so without an explicit @Inject token Nest
 * looked up the wrong provider and @Optional() silently injected undefined -- on staging the
 * feed reported "not configured" with both env vars set. These tests go through the real
 * ParentLinkModule and the real container.
 */
@Global()
@Module({
  providers: [
    { provide: 'DRIZZLE_DB', useValue: {} },
    { provide: PasswordHasherService, useValue: {} },
  ],
  exports: ['DRIZZLE_DB', PasswordHasherService],
})
class StubInfraModule {}

const ENV_KEYS = ['CENTRAL_ADMIN_URL', 'CENTRAL_ADMIN_SERVICE_TOKEN'] as const;

async function compile() {
  return Test.createTestingModule({
    imports: [StubInfraModule, ParentLinkModule],
    providers: [OwnerActivationService, DeviceService],
  }).compile();
}

describe('ParentLinkClient wiring through the real Nest container', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('hands the configured client to ParentSyncService, OwnerActivationService and DeviceService', async () => {
    process.env.CENTRAL_ADMIN_URL = 'https://parent.invalid';
    process.env.CENTRAL_ADMIN_SERVICE_TOKEN = 'test-token';
    const moduleRef = await compile();

    const client = moduleRef.get(ParentLinkClient);
    expect(client).toBeInstanceOf(HttpParentLinkClient);

    const sync = moduleRef.get(ParentSyncService);
    expect(sync.isConfigured()).toBe(true);
    expect((sync as any).parent).toBe(client);
    expect((moduleRef.get(OwnerActivationService) as any).parent).toBe(client);
    expect((moduleRef.get(DeviceService) as any).parentLink).toBe(client);
  });

  it('reports not configured, and injects null, when the environment is unset', async () => {
    delete process.env.CENTRAL_ADMIN_URL;
    delete process.env.CENTRAL_ADMIN_SERVICE_TOKEN;
    const moduleRef = await compile();

    expect(moduleRef.get(ParentSyncService).isConfigured()).toBe(false);
    expect((moduleRef.get(OwnerActivationService) as any).parent).toBeNull();
    expect((moduleRef.get(DeviceService) as any).parentLink).toBeNull();
  });
});

describe('ParentLinkModule refuses an insecure transport at boot', () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = [...ENV_KEYS, 'CENTRAL_ADMIN_ALLOW_INSECURE'];
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('fails the Nest compile for plain http to a LAN host, and starts with the staging flag', async () => {
    process.env.CENTRAL_ADMIN_URL = 'http://192.168.1.199:4100';
    process.env.CENTRAL_ADMIN_SERVICE_TOKEN = 'test-token';
    delete process.env.CENTRAL_ADMIN_ALLOW_INSECURE;
    await expect(compile()).rejects.toThrow(/CENTRAL_ADMIN_URL must use https/);

    process.env.CENTRAL_ADMIN_ALLOW_INSECURE = '1';
    const moduleRef = await compile();
    expect(moduleRef.get(ParentSyncService).isConfigured()).toBe(true);
  });
});
