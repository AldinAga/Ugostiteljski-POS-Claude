import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { setLicenceLockLevel } from '@/lib/licenceLock';
import { isOff } from '@/lib/__tests__/licenceStates';
import { CASES_402, lockLike, preflight, serverError } from '@/lib/__tests__/licence402Cases';

const save = vi.fn();
const query = vi.fn();
vi.mock('@/hooks', () => ({
  useLocations: () => ({ data: [{ id: 'l1', name: 'Centar' }], isLoading: false }),
}));
vi.mock('@/hooks/useStornoThreshold', () => ({
  useStornoThreshold: () => query(),
  useSaveStornoThreshold: () => ({ mutateAsync: save, isPending: false }),
}));
vi.mock('@/components/PermissionGate', () => ({ useAnyPermission: () => true }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't1' } }),
}));

import { StornoThresholdSection } from '../settings/StornoThresholdSection';

const row = {
  locationId: 'l1',
  thresholdMinor: 150000,
  version: 2,
  appliedVersion: null,
  appliedThresholdMinor: null,
  appliedAt: null,
  updatedAt: null,
  updatedBy: null,
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  setLicenceLockLevel('none');
});

describe.each(CASES_402)('storno threshold, $name', (c) => {
  it('read: the licence text is on screen exactly once, in one alert', () => {
    query.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: serverError(c),
    });
    render(<StornoThresholdSection />);
    expect(screen.getAllByText(c.text)).toHaveLength(1);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
  });

  it('write, server 402: exactly once, not the generic text', async () => {
    query.mockReturnValue({ data: row, isLoading: false, isError: false });
    save.mockRejectedValue(serverError(c));
    render(<StornoThresholdSection />);
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj prag' }));
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByText(/Operacija nije uspela/)).toBeNull();
  });

  it('write under the lock: the button and the field are off, nothing is sent', () => {
    query.mockReturnValue({ data: row, isLoading: false, isError: false });
    lockLike(c);
    save.mockImplementation(preflight('/fiscal/storno-approval-threshold'));
    render(<StornoThresholdSection />);
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj prag' }))).toBe(true);
    expect((screen.getByLabelText('Prag u dinarima (din.)') as HTMLInputElement).readOnly).toBe(
      true
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj prag' }));
    expect(save).not.toHaveBeenCalled();
  });
});
