import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapSession, clearSessionMemory, getCsrfToken } from './sessionAuth';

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
});
