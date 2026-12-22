import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('@/lib/licenceStatusFlag', () => ({ LICENCE_STATUS_ENABLED: true }));
const query = vi.fn();
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => query() }));
import { useLicenceLocked } from '../useLicenceLocked';

const locked = () => renderHook(() => useLicenceLocked()).result.current;

describe('useLicenceLocked', () => {
  beforeEach(() => query.mockReset());
  it('is true only for a fetched EXPIRED', () => {
    query.mockReturnValue({ data: { state: 'EXPIRED' } });
    expect(locked()).toBe(true);
  });
  it.each([
    ['VALID', { data: { state: 'VALID' } }],
    ['GRACE', { data: { state: 'GRACE' } }],
    ['NONE', { data: { state: 'NONE' } }],
    ['loading', { data: undefined, isLoading: true }],
    ['network error', { data: undefined, isError: true, error: new Error('x') }],
  ])('is false for %s', (_n, result) => {
    query.mockReturnValue(result);
    expect(locked()).toBe(false);
  });
});
