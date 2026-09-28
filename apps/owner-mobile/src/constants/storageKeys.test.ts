import { describe, expect, it } from 'vitest';
import { STORAGE_KEYS } from './index';

describe('STORAGE_KEYS', () => {
  it('are all valid expo-secure-store keys (native SecureStore throws otherwise)', () => {
    // Same rule as expo-secure-store's isValidKey().
    for (const key of Object.values(STORAGE_KEYS)) {
      expect(key, key).toMatch(/^[\w.-]+$/);
    }
  });
});
