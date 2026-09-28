import { describe, expect, it } from 'vitest';
import { LEGACY_WEB_KEYS, purgeLegacyWebKeys } from './legacyKeys';

describe('purgeLegacyWebKeys', () => {
  it('removes every legacy key and leaves the new ones alone', () => {
    const store = new Map<string, string>([
      ['@pos/auth_tokens', 'old-jwt'],
      ['@pos/theme', 'dark'],
      ['pos.auth_tokens', 'new-jwt'],
    ]);
    purgeLegacyWebKeys({ removeItem: (k) => void store.delete(k) });
    expect([...store.keys()]).toEqual(['pos.auth_tokens']);
    expect(LEGACY_WEB_KEYS).toContain('@pos/user_data');
  });

  it('never throws, even when storage does or is missing', () => {
    expect(() =>
      purgeLegacyWebKeys({
        removeItem: () => {
          throw new Error('SecurityError');
        },
      })
    ).not.toThrow();
    expect(() => purgeLegacyWebKeys(null)).not.toThrow();
  });
});
