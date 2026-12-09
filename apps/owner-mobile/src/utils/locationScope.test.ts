import { describe, expect, it } from 'vitest';
import { GLOBAL_LOCATION_KEY, resolveReportLocation, resolveScope } from './locationScope';
import { isSessionScopedPreference } from './preferences';

describe('resolveReportLocation', () => {
  const locs = [
    { id: 'a', name: 'Smoke lokal' },
    { id: 'b', name: 'Bašta' },
  ];
  it('uses the first location ID and its name for the all-locations report scope', () => {
    expect(resolveReportLocation('all', locs)).toEqual({ id: 'a', name: 'Smoke lokal' });
  });
  it('uses the explicitly selected location ID and its own name', () => {
    expect(resolveReportLocation('b', locs)).toEqual({ id: 'b', name: 'Bašta' });
  });
  it('uses the first location for a stale selection and disables reporting when none exist', () => {
    expect(resolveReportLocation('gone', locs)).toEqual({ id: 'a', name: 'Smoke lokal' });
    expect(resolveReportLocation('all', [])).toBeUndefined();
  });
});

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
