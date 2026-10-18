import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/config', () => ({ config: { tenant: { defaultTenantId: 'build-tenant' } } }));

const { getActiveTenantId } = await import('./tenant');
const { saveDeviceCredential, clearDeviceCredential } = await import('./deviceCredential');

describe('getActiveTenantId', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('is the tenant of the paired device, not the one baked into the build', () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'paired-tenant' });
    expect(getActiveTenantId()).toBe('paired-tenant');
  });

  it('switches when the terminal is re-paired to another restaurant', () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'tenant-a' });
    saveDeviceCredential({ deviceId: 'd2', credential: 'd'.repeat(64), tenantId: 'tenant-b' });
    expect(getActiveTenantId()).toBe('tenant-b');
  });

  it('falls back to the build value only for an unpaired dev build', () => {
    expect(getActiveTenantId()).toBe('build-tenant');
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'paired-tenant' });
    clearDeviceCredential();
    expect(getActiveTenantId()).toBe('build-tenant');
  });

  it('a pairing saved by an older bundle (no tenant stored) still falls back to the build value', () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64) });
    expect(getActiveTenantId()).toBe('build-tenant');
  });
});
