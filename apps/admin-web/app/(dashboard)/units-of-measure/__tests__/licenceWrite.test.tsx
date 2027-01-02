import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const refuse = (endpoint: string) => async () => {
  const { assertWritable } = await import('@/lib/licenceLock');
  assertWritable(endpoint);
};
const create = vi.fn(refuse('/inventory/units-of-measure'));
vi.mock('@/hooks', () => ({
  useUnitsOfMeasure: () => ({ data: [], isLoading: false, isError: false }),
  useCreateUnitOfMeasure: () => ({ mutateAsync: create, isPending: false }),
  useUpdateUnitOfMeasure: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteUnitOfMeasure: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import UnitsOfMeasurePage from '../page';

afterEach(() => {
  resetLicenceState();
  create.mockClear();
});

describe('units of measure: saving per licence state', () => {
  it.each(WRITE_STATES)('$name', async ({ status, text }) => {
    applyLicenceState(status);
    render(<UnitsOfMeasurePage />);
    const open = screen.getByRole('button', { name: 'Nova jedinica mere' });
    if (text) {
      // Locked: the button is off and the reason is on screen before any click.
      expect(isOff(open)).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      return;
    }
    expect(isOff(open)).toBe(false);
    fireEvent.click(open);
    fireEvent.change(screen.getByLabelText('Kod'), { target: { value: 'KG' } });
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Kilogram' } });
    fireEvent.change(screen.getByLabelText('Skraćenica'), { target: { value: 'kg' } });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText('Kod').closest('form')!);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(create).toHaveBeenCalledOnce();
  });

  it('the open form can still be closed after the licence lapses', () => {
    render(<UnitsOfMeasurePage />);
    fireEvent.click(screen.getByRole('button', { name: 'Nova jedinica mere' }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByLabelText('Kod'))).toBe(true);
    const close = screen.getByRole('button', { name: 'Zatvori' });
    expect(isOff(close)).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByLabelText('Kod')).toBeNull();
  });
});
