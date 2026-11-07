import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiClient = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient }));
vi.mock('@/utils/tenant', () => ({ getActiveTenantId: () => 'tenant-1' }));

import { loadRestaurantBrand, rememberedBrand } from './useRestaurantBrand';

const LOGO = 'http://192.168.1.199:13000/uploads/tenants/t1/branding/logo-1.png';
const STORAGE_KEY = 'pos.restaurantBrand';

beforeEach(() => {
  apiClient.get.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('restaurant brand on the till', () => {
  it('outside the gateway uses the logo URL as is', async () => {
    apiClient.get.mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null });
    await expect(loadRestaurantBrand()).resolves.toEqual({ name: 'Dunja', logoSrc: LOGO });
    expect(apiClient.get).toHaveBeenCalledTimes(1);
  });

  it('behind the gateway fetches the logo through the client as a data URL and remembers it', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    apiClient.get
      .mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null })
      .mockResolvedValueOnce(new Blob(['png'], { type: 'image/png' }));
    const brand = await loadRestaurantBrand();
    expect(brand?.logoSrc).toMatch(/^data:image\/png;base64,/);
    expect(apiClient.get).toHaveBeenNthCalledWith(1, '/tenants/me/branding');
    expect(apiClient.get).toHaveBeenNthCalledWith(2, '/uploads/tenants/t1/branding/logo-1.png', {
      responseType: 'blob',
    });
    expect(rememberedBrand()).toEqual(brand);
  });

  it('behind the gateway leaves out a logo stored outside the cloud uploads folder', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    apiClient.get.mockResolvedValueOnce({
      name: 'Dunja',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: null,
    });
    await expect(loadRestaurantBrand()).resolves.toEqual({ name: 'Dunja', logoSrc: null });
    expect(apiClient.get).toHaveBeenCalledTimes(1);
  });

  it('keeps the name when the logo itself fails to load', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    apiClient.get
      .mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null })
      .mockRejectedValueOnce(new Error('404'));
    await expect(loadRestaurantBrand()).resolves.toEqual({ name: 'Dunja', logoSrc: null });
  });

  it('remembers the brand of this restaurant only', () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ tenantId: 'tenant-1', name: 'Dunja', logoSrc: 'data:image/png;base64,AA' })
    );
    expect(rememberedBrand()).toEqual({ name: 'Dunja', logoSrc: 'data:image/png;base64,AA' });

    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ tenantId: 'tenant-2', name: 'Drugi', logoSrc: null })
    );
    expect(rememberedBrand()).toBeNull();
  });

  it('does not remember an oversized logo, only the name', async () => {
    apiClient.get.mockResolvedValueOnce({
      name: 'Dunja',
      logoUrl: `data:image/png;base64,${'A'.repeat(500_000)}`,
      primaryColor: null,
    });
    await loadRestaurantBrand();
    expect(rememberedBrand()).toEqual({ name: 'Dunja', logoSrc: null });
  });
});
