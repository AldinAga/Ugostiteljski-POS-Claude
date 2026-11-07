import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ api, default: {} }));

import { resetRestaurantBrandCache, useRestaurantBrand } from './useRestaurantBrand';

const LOGO = 'http://192.168.1.199:13000/uploads/tenants/t1/branding/logo-1.png';

beforeEach(() => {
  api.get.mockReset();
  resetRestaurantBrandCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('useRestaurantBrand', () => {
  it('uses the logo URL as is outside the gateway', async () => {
    api.get.mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null });
    const { result } = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(result.current).toEqual({ name: 'Dunja', logoSrc: LOGO }));
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('behind the gateway fetches the logo through the client and shows it as a data URL', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    api.get
      .mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null })
      .mockResolvedValueOnce(new Blob(['png'], { type: 'image/png' }));
    const { result } = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(result.current?.logoSrc).toMatch(/^data:image\/png;base64,/));
    expect(api.get).toHaveBeenLastCalledWith('/uploads/tenants/t1/branding/logo-1.png', {
      responseType: 'blob',
    });
  });

  it('behind the gateway leaves out a logo stored outside the cloud uploads folder', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    api.get.mockResolvedValueOnce({
      name: 'Dunja',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: null,
    });
    const { result } = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(result.current).toEqual({ name: 'Dunja', logoSrc: null }));
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('keeps the name when the logo itself fails to load', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    api.get
      .mockResolvedValueOnce({ name: 'Dunja', logoUrl: LOGO, primaryColor: null })
      .mockRejectedValueOnce(new Error('404'));
    const { result } = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(result.current).toEqual({ name: 'Dunja', logoSrc: null }));
  });

  it('shows nothing when the branding call fails, and retries on the next mount', async () => {
    api.get.mockRejectedValueOnce(new Error('offline'));
    const first = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    expect(first.result.current).toBeNull();
    first.unmount();

    api.get.mockResolvedValueOnce({ name: 'Dunja', logoUrl: null, primaryColor: null });
    const second = renderHook(() => useRestaurantBrand());
    await waitFor(() => expect(second.result.current).toEqual({ name: 'Dunja', logoSrc: null }));
  });
});
