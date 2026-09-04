import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  getCsrfToken,
  setUnauthorizedHandler,
} from '../sessionAuth';

const session = {
  id: 'central-1',
  email: 'support@central.pos',
  displayName: 'Support Operator',
  role: 'support' as const,
  csrfToken: 'central-csrf',
};

describe('central session bootstrap', () => {
  beforeEach(() => {
    clearSessionMemory();
    setUnauthorizedHandler(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shares one in-flight /auth/me request across concurrent callers', async () => {
    let resolveFetch!: (value: Response | PromiseLike<Response>) => void;
    const fetchMock = vi.fn(
      () => new Promise((resolve) => (resolveFetch = resolve)) as Promise<Response>
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = bootstrapSession();
    const second = bootstrapSession();
    expect(fetchMock).toHaveBeenCalledOnce();
    resolveFetch({ ok: true, status: 200, json: async () => session } as Response);

    await expect(Promise.all([first, second])).resolves.toEqual([session, session]);
    expect(getCsrfToken()).toBe('central-csrf');
  });

  it('does not reuse a cached negative result after login succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => session });
    vi.stubGlobal('fetch', fetchMock);

    await expect(bootstrapSession()).resolves.toBeNull();
    acceptSession('csrf-from-login');
    await expect(bootstrapSession()).resolves.toEqual(session);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
