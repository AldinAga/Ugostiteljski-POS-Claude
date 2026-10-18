import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';

vi.mock('@/utils/config', () => ({
  config: {
    api: { baseUrl: '/api/backend', timeout: 1000 },
    tenant: { defaultTenantId: 'build-tenant' },
  },
}));

const { withTenantHeader } = await import('./client');
const { saveDeviceCredential } = await import('@/utils/deviceCredential');

const request = (headers: Record<string, string> = {}) =>
  ({ headers: new AxiosHeaders(headers) }) as unknown as InternalAxiosRequestConfig;

describe('x-tenant-id on cloud requests', () => {
  beforeEach(() => localStorage.clear());

  it("is the paired device's tenant", () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'tenant-real' });
    expect(withTenantHeader(request()).headers.get('x-tenant-id')).toBe('tenant-real');
  });

  it('falls back to the build value for an unpaired dev build', () => {
    expect(withTenantHeader(request()).headers.get('x-tenant-id')).toBe('build-tenant');
  });

  it('never overrides a header the caller set', () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'tenant-real' });
    expect(
      withTenantHeader(request({ 'x-tenant-id': 'explicit' })).headers.get('x-tenant-id')
    ).toBe('explicit');
  });
});
