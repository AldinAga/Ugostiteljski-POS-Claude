import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('./client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import { brandingApi } from './brandingApi';

beforeEach(() => get.mockReset());

describe('brandingApi', () => {
  it('reads the signed-in restaurant brand from the cloud route that serves it', async () => {
    get.mockResolvedValueOnce({ name: 'Dunja', logoUrl: 'http://x/logo.png', primaryColor: null });
    await expect(brandingApi.own()).resolves.toEqual({
      name: 'Dunja',
      logoUrl: 'http://x/logo.png',
      primaryColor: null,
    });
    expect(get).toHaveBeenCalledWith('/tenants/me/branding');
  });
});
