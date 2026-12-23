import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useLicenceStatus } from '../useLicenceStatus';
import { assertWritable, setLicenceLockLevel } from '@/lib/licenceLock';

// The whole path: GET /licence/status through the hook -> lock store -> the refusal of a write
// before any request, with the exact sentence for that reason.
const wrap = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

afterEach(() => {
  setLicenceLockLevel('none');
  vi.unstubAllGlobals();
});

const refusalFor = async (body: Record<string, unknown>) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
  );
  const r = renderHook(() => useLicenceStatus(), { wrapper: wrap });
  await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
  try {
    assertWritable('/settings');
  } catch (e) {
    return (e as Error).message;
  }
  return null; // not refused
};

describe('status -> pre-flight text', () => {
  it.each([
    [
      { state: 'EXPIRED', reason: 'suspended' },
      'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.',
    ],
    [
      { state: 'EXPIRED', reason: 'revoked' },
      'Licenca je opozvana. Rad je blokiran. Obratite se podršci.',
    ],
    [
      { state: 'EXPIRED', reason: 'cancelled' },
      'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.',
    ],
    [{ state: 'EXPIRED', reason: 'unknown' }, 'Licenca je blokirana. Obratite se podršci.'],
    [
      { state: 'NONE', reason: null },
      'Nema aktivne licence. Za aktivaciju ili ponovno aktiviranje se obratite podršci.',
    ],
  ])('%j', async (status, text) => {
    expect(await refusalFor(status)).toBe(text);
  });

  it('a real expiry says istekla', async () => {
    expect(await refusalFor({ state: 'EXPIRED', reason: 'expired' })).toMatch(
      /^Licenca je istekla\./
    );
  });

  it('VALID does not refuse', async () => {
    expect(await refusalFor({ state: 'VALID', reason: null })).toBeNull();
  });
});
