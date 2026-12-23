import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WRITE_STATES, applyLicenceState, resetLicenceState } from '@/lib/__tests__/licenceStates';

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
    fireEvent.click(screen.getByRole('button', { name: 'Nova jedinica mere' }));
    fireEvent.change(screen.getByLabelText('Kod'), { target: { value: 'KG' } });
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Kilogram' } });
    fireEvent.change(screen.getByLabelText('Skraćenica'), { target: { value: 'kg' } });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText('Kod').closest('form')!);
    });
    if (text) {
      expect(screen.getByRole('alert').textContent).toMatch(text);
    } else {
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });
});
