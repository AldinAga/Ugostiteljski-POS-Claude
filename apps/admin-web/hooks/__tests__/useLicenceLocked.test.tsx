import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useLicenceLocked } from '../useLicenceLocked';
import { setLicenceLocked } from '@/lib/licenceLock';

afterEach(() => setLicenceLocked(false));

describe('useLicenceLocked', () => {
  it('is false by default (loading/error/unknown)', () => {
    expect(renderHook(() => useLicenceLocked()).result.current).toBe(false);
  });
  it('follows the lock live, without a provider', () => {
    const { result } = renderHook(() => useLicenceLocked());
    act(() => setLicenceLocked(true));
    expect(result.current).toBe(true);
    act(() => setLicenceLocked(false));
    expect(result.current).toBe(false);
  });
});
