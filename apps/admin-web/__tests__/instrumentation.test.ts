import { afterEach, describe, expect, it, vi } from 'vitest';
import { register } from '../instrumentation';

const BAD = { NODE_ENV: 'production', CLOUD_API_INTERNAL_URL: 'http://localhost:3000' };

function setEnv(env: Record<string, string>) {
  vi.unstubAllEnvs();
  for (const k of ['CLOUD_API_INTERNAL_URL', 'PROXY_IDENTITY_ADMIN_WEB', 'NEXT_PHASE']) {
    vi.stubEnv(k, '');
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
}

describe('instrumentation.register', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws in the nodejs runtime on unsafe production env, naming the variable not the value', async () => {
    setEnv({ ...BAD, NEXT_RUNTIME: 'nodejs' });
    const err = await register().then(
      () => null,
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('CLOUD_API_INTERNAL_URL');
    expect(err!.message).not.toContain('localhost');
  });

  it('does nothing in the edge runtime', async () => {
    setEnv({ ...BAD, NEXT_RUNTIME: 'edge' });
    await expect(register()).resolves.toBeUndefined();
  });

  it('does nothing during next build', async () => {
    setEnv({ ...BAD, NEXT_RUNTIME: 'nodejs', NEXT_PHASE: 'phase-production-build' });
    await expect(register()).resolves.toBeUndefined();
  });
});
