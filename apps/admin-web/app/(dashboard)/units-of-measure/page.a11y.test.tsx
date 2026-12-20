/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import UnitsOfMeasurePage from './page';

const state = vi.hoisted(() => ({
  query: { data: undefined as unknown, isLoading: false, isError: false },
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  useUnitsOfMeasure: () => state.query,
  useCreateUnitOfMeasure: () => ({ mutateAsync: vi.fn() }),
  useUpdateUnitOfMeasure: () => ({ mutateAsync: vi.fn() }),
  useDeleteUnitOfMeasure: () => ({ mutateAsync: vi.fn() }),
}));

const unit = { id: 'u1', code: 'kg', name: 'Kilogram', abbreviation: 'kg', type: 'weight' };

beforeEach(() => {
  state.query = { data: [unit], isLoading: false, isError: false };
});

it('announces loading with role=status', () => {
  state.query = { data: undefined, isLoading: true, isError: false };
  render(<UnitsOfMeasurePage />);
  expect(screen.getByRole('status').textContent).toContain('Učitavanje');
});

it('shows a load error as an alert, never as the empty state', () => {
  state.query = { data: undefined, isLoading: false, isError: true };
  render(<UnitsOfMeasurePage />);
  expect(screen.getByRole('alert').textContent).toContain('Nije moguće učitati');
  expect(screen.queryByText(/Nema jedinica mere/)).toBeNull();
});

it('gives the table a caption and column headers with scope', () => {
  render(<UnitsOfMeasurePage />);
  expect(screen.getByRole('table', { name: 'Jedinice mere' })).toBeTruthy();
  expect(screen.getAllByRole('columnheader').every((h) => h.getAttribute('scope') === 'col')).toBe(
    true
  );
});

it('names the row actions after the unit', () => {
  render(<UnitsOfMeasurePage />);
  expect(screen.getByRole('button', { name: 'Uredi Kilogram' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Obriši Kilogram' })).toBeTruthy();
});

it('labels every form field, not just by placeholder', () => {
  render(<UnitsOfMeasurePage />);
  fireEvent.click(screen.getByRole('button', { name: 'Nova jedinica mere' }));
  for (const name of [
    'Kod',
    'Naziv',
    'Skraćenica',
    'Bazna jedinica mere (ID)',
    'Faktor konverzije',
  ]) {
    expect(
      screen.getByRole(name === 'Faktor konverzije' ? 'spinbutton' : 'textbox', { name })
    ).toBeTruthy();
  }
});

it('marks empty required fields invalid and ties them to the alert', () => {
  render(<UnitsOfMeasurePage />);
  fireEvent.click(screen.getByRole('button', { name: 'Nova jedinica mere' }));
  fireEvent.submit(screen.getByRole('textbox', { name: 'Kod' }).closest('form')!);
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain('obavezni');
  const code = screen.getByRole('textbox', { name: 'Kod' });
  expect(code.getAttribute('aria-invalid')).toBe('true');
  expect(code.getAttribute('aria-describedby')).toBe(alert.id);
});
