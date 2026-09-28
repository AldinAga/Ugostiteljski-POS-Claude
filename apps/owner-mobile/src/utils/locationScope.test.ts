import { describe, expect, it } from 'vitest';
import { GLOBAL_LOCATION_KEY, resolveScope } from './locationScope';
import { isSessionScopedPreference } from './preferences';

describe('resolveScope', () => {
  it('keeps a stored id that is still one of the tenant locations', () => {
    expect(resolveScope('b', ['a', 'b'])).toBe('b');
  });
  it('falls back to all when the stored id is unknown', () => {
    expect(resolveScope('gone', ['a', 'b'])).toBe('all');
  });
  it('keeps all as all', () => {
    expect(resolveScope('all', ['a'])).toBe('all');
  });
  it('the persisted key is wiped on logout (shared phones)', () => {
    expect(isSessionScopedPreference(GLOBAL_LOCATION_KEY)).toBe(true);
  });
});
