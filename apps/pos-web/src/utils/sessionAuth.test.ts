import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  getCsrfToken,
  notifyUnauthorized,
} from './sessionAuth';

const session = {
  id: 'employee-1',
  firstName: 'Ana',
  lastName: 'Anić',
  email: 'ana@example.com',
  tenantId: 'tenant-1',
  permissions: ['kds.read'],
  csrfToken: 'csrf-1',
};

describe('session bootstrap', () => {
  beforeEach(() => {
    clearSessionMemory();
    vi.restoreAllMocks();
  });

  it('is single-flight and keeps CSRF only in memory', async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise((resolve) => (resolveFetch = resolve)));

    const first = bootstrapSession();
    const second = bootstrapSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(new Response(JSON.stringify(session), { status: 200 }));
    await expect(Promise.all([first, second])).resolves.toEqual([session, session]);
    expect(getCsrfToken()).toBe('csrf-1');
    expect(fetchMock).toHaveBeenCalledWith('/api/backend/auth/me', {
      method: 'GET',
      credentials: 'include',
      headers: { 'X-Client-Cookie-Capable': '1' },
      cache: 'no-store',
    });
  });

  it('re-fetches bootstrap after a cached anonymous result is followed by login', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(session), { status: 200 }));

    await expect(bootstrapSession()).resolves.toBeNull();
    acceptSession('login-csrf');
    await expect(bootstrapSession()).resolves.toEqual(session);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCsrfToken()).toBe('csrf-1');
  });

  it('does not return a cached user after a request reports 401', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(session), { status: 200 }));

    await expect(bootstrapSession()).resolves.toEqual(session);
    notifyUnauthorized();
    await expect(bootstrapSession()).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getCsrfToken()).toBeNull();
  });
});
