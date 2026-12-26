import { afterEach, describe, expect, it, vi } from 'vitest';

async function flag(value?: string) {
  vi.resetModules();
  if (value === undefined) vi.stubEnv('NEXT_PUBLIC_COGS_ENABLED', undefined as unknown as string);
  else vi.stubEnv('NEXT_PUBLIC_COGS_ENABLED', value);
  return (await import('../cogsFlag')).COGS_ENABLED;
}

describe('COGS_ENABLED', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is on when unset', async () => expect(await flag()).toBe(true));
  it('is on for "true"', async () => expect(await flag('true')).toBe(true));
  it('is off only for an explicit "false"', async () => expect(await flag('false')).toBe(false));
});
