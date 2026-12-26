/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  locations: { data: undefined as unknown, isLoading: false, isError: false },
  areas: { data: undefined as unknown, isLoading: false, isError: false },
}));

vi.mock('@/hooks', () => ({
  useLocations: () => state.locations,
  useAreas: () => state.areas,
  useTables: () => ({ data: [], isLoading: false, isError: false }),
  useCreateTable: () => ({ mutateAsync: vi.fn() }),
  useUpdateTable: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
  useDeactivateTable: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import TablesLayoutPage from './../page';

beforeEach(() => {
  state.locations = { data: [{ id: 'l1', name: 'Lokal' }], isLoading: false, isError: false };
  state.areas = {
    data: [
      { id: 'a1', name: 'Bašta' },
      { id: 'a2', name: 'Sala' },
    ],
    isLoading: false,
    isError: false,
  };
});

it('reports a failed areas load as an alert, not as "no areas"', () => {
  state.areas = { data: undefined, isLoading: false, isError: true };
  render(<TablesLayoutPage />);
  expect(screen.getByRole('alert').textContent).toContain('prostorije');
  expect(screen.queryByText(/nema prostorija/)).toBeNull();
});

it('reports a failed locations load as an alert, not as "no locations"', () => {
  state.locations = { data: undefined, isLoading: false, isError: true };
  state.areas = { data: [], isLoading: false, isError: false };
  render(<TablesLayoutPage />);
  expect(screen.getByRole('alert').textContent).toContain('lokacije');
  expect(screen.queryByText('Nema lokacija')).toBeNull();
});

it('exposes the selected area with aria-pressed', () => {
  render(<TablesLayoutPage />);
  expect(screen.getByRole('button', { name: 'Bašta' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Sala' }).getAttribute('aria-pressed')).toBe('false');
});

it('announces the empty plan with role=status', () => {
  render(<TablesLayoutPage />);
  expect(screen.getByRole('status').textContent).toContain('Nema stolova');
});

it('ties an invalid table number to the error message', () => {
  render(<TablesLayoutPage />);
  fireEvent.click(screen.getByRole('button', { name: '+ Novi sto' }));
  fireEvent.submit(screen.getByLabelText('Broj stola').closest('form')!);
  const alert = screen.getByRole('alert');
  const input = screen.getByLabelText('Broj stola');
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(input.getAttribute('aria-describedby')).toBe(alert.id);
});
