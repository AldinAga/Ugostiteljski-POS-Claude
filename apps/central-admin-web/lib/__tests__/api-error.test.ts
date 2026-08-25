import { describe, it, expect, afterEach } from 'vitest';
import { ApiError, classifyApiFailure } from '@/lib/api-error';
import { useMockApi } from '@/lib/env';

/**
 * Two guarantees live here, and both exist because this app used to make "broken",
 * "empty" and "fake" indistinguishable:
 *
 *   1. Mock mode is OPT-IN. A build that forgets the env var must talk to the real API,
 *      never quietly serve fixtures.
 *   2. Failures are classified, not lumped. 401 (your session), 5xx/network (retry may
 *      help) and 404 (waiting will never help) are different facts and must stay so.
 */

const ORIGINAL = process.env.NEXT_PUBLIC_USE_MOCK_API;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.NEXT_PUBLIC_USE_MOCK_API;
  else process.env.NEXT_PUBLIC_USE_MOCK_API = ORIGINAL;
});

describe('useMockApi', () => {
  it('defaults to the REAL api when the flag is unset', () => {
    delete process.env.NEXT_PUBLIC_USE_MOCK_API;
    expect(useMockApi()).toBe(false);
  });

  it.each(['false', '0', '', 'yes', 'TRUE', 'anything'])(
    'stays on the real api for %o — only an explicit opt-in turns mocks on',
    (value) => {
      process.env.NEXT_PUBLIC_USE_MOCK_API = value;
      expect(useMockApi()).toBe(false);
    }
  );

  it.each(['true', '1'])('opts into mock fixtures for %o', (value) => {
    process.env.NEXT_PUBLIC_USE_MOCK_API = value;
    expect(useMockApi()).toBe(true);
  });
});

describe('classifyApiFailure', () => {
  it('treats 401 as a session problem that retrying cannot fix', () => {
    const failure = classifyApiFailure(new ApiError('Unauthorized', 401, '/tenants'));
    expect(failure.kind).toBe('auth');
    expect(failure.retryable).toBe(false);
    expect(failure.requiresLogin).toBe(true);
    expect(failure.title).toMatch(/Sesija/);
  });

  it('treats 403 the same way as 401', () => {
    const failure = classifyApiFailure(new ApiError('Forbidden', 403, '/tenants'));
    expect(failure.kind).toBe('auth');
    expect(failure.requiresLogin).toBe(true);
  });

  it('treats 404 as an unimplemented route where waiting will not help', () => {
    const failure = classifyApiFailure(new ApiError('Not Found', 404, '/support/tickets'));
    expect(failure.kind).toBe('unimplemented');
    expect(failure.retryable).toBe(false);
    expect(failure.requiresLogin).toBe(false);
    expect(failure.detail).toMatch(/neće pomoći/);
  });

  it('treats 5xx as retryable and says out loud it is not an empty result', () => {
    const failure = classifyApiFailure(new ApiError('boom', 503, '/devices'));
    expect(failure.kind).toBe('server');
    expect(failure.retryable).toBe(true);
    expect(failure.detail).toMatch(/NIJE prazan rezultat/);
  });

  it('treats a rejected fetch (no response at all) as a retryable network failure', () => {
    const failure = classifyApiFailure(ApiError.network('/audit', new TypeError('fetch failed')));
    expect(failure.kind).toBe('network');
    expect(failure.status).toBeNull();
    expect(failure.retryable).toBe(true);
    expect(failure.detail).toMatch(/NIJE prazan rezultat/);
  });

  it('falls back to the network verdict for an untyped error rather than claiming success', () => {
    const failure = classifyApiFailure(new Error('something odd'));
    expect(failure.kind).toBe('network');
    expect(failure.retryable).toBe(true);
  });
});
