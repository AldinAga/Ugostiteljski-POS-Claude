import { afterEach, describe, expect, it, vi } from 'vitest';

async function flag(value?: string) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_ITEM_BALANCES_ENABLED', value as string);
  return (await import('../itemBalancesFlag')).ITEM_BALANCES_ENABLED;
}

describe('ITEM_BALANCES_ENABLED', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is off when unset', async () => expect(await flag(undefined)).toBe(false));
  it('is off for "false", "1" and "TRUE"', async () => {
    expect(await flag('false')).toBe(false);
    expect(await flag('1')).toBe(false);
    expect(await flag('TRUE')).toBe(false);
  });
  it('is on only for exactly "true"', async () => expect(await flag('true')).toBe(true));
});
