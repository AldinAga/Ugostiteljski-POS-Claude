import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/chime', () => ({
  installChimeUnlock: vi.fn(),
  playChime: vi.fn(),
}));
vi.mock('@/stores/guestRequests', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/guestRequests')>();
  return { ...actual, addGuestRequestToast: vi.fn() };
});

import { playChime } from '@/utils/chime';
import { addGuestRequestToast, type GuestRequest } from '@/stores/guestRequests';
import { announceGuestRequestBatch } from './useGuestRequestsRefresh';

const req = (id: string): GuestRequest => ({
  id,
  locationId: 'loc-1',
  tableId: `tb-${id}`,
  tableLabel: 'Sto 4',
  type: 'call_waiter',
  status: 'open',
  createdAt: '2026-09-26T10:00:00Z',
});

describe('announceGuestRequestBatch', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('plays exactly one chime for several requests seen in the same tick', () => {
    announceGuestRequestBatch([req('a'), req('b'), req('c')]);

    expect(playChime).toHaveBeenCalledTimes(1);
    expect(addGuestRequestToast).toHaveBeenCalledTimes(3);
    expect(vi.mocked(addGuestRequestToast).mock.calls[0][0]).toEqual(req('a'));
    expect(vi.mocked(addGuestRequestToast).mock.calls[2][0]).toEqual(req('c'));
  });

  it('does not chime when the batch is empty', () => {
    announceGuestRequestBatch([]);

    expect(playChime).not.toHaveBeenCalled();
    expect(addGuestRequestToast).not.toHaveBeenCalled();
  });
});
