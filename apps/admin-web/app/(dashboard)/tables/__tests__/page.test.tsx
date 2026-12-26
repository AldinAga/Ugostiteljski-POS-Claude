import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const mutate = vi.fn();
const table = {
  id: 't1',
  number: 5,
  name: 'Terasa 5',
  capacity: 4,
  status: 'available',
  isActive: true,
  position: { x: 100, y: 200 },
  settings: { shape: 'round' },
};

vi.mock('@/hooks', () => ({
  useLocations: () => ({ data: [{ id: 'l1', name: 'Lokal' }] }),
  useAreas: () => ({ data: [{ id: 'a1', name: 'Bašta' }], isLoading: false }),
  useTables: () => ({ data: [table], isLoading: false, isError: false }),
  useCreateTable: () => ({ mutateAsync: vi.fn() }),
  useUpdateTable: () => ({ mutate, mutateAsync: vi.fn() }),
  useDeactivateTable: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import TablesLayoutPage from '../page';

describe('tables floor plan keyboard', () => {
  beforeEach(() => mutate.mockClear());

  it('labels the table with name and position', () => {
    render(<TablesLayoutPage />);
    const btn = screen.getByRole('button', {
      name: /Terasa 5, 4 mesta, slobodan, pozicija 100, 200/,
    });
    expect(btn).toBeTruthy();
  });

  it('moves a focused table with arrows and saves', () => {
    render(<TablesLayoutPage />);
    const btn = screen.getByRole('button', { name: /Terasa 5/ });
    fireEvent.keyDown(btn, { key: 'ArrowRight' });
    expect(mutate).toHaveBeenCalledWith(
      { id: 't1', data: { position: { x: 110, y: 200 } } },
      expect.anything()
    );
    fireEvent.keyDown(btn, { key: 'ArrowUp', shiftKey: true });
    expect(mutate).toHaveBeenLastCalledWith(
      { id: 't1', data: { position: { x: 110, y: 150 } } },
      expect.anything()
    );
  });

  it('opens the edit dialog on Enter', () => {
    render(<TablesLayoutPage />);
    fireEvent.keyDown(screen.getByRole('button', { name: /Terasa 5/ }), { key: 'Enter' });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
