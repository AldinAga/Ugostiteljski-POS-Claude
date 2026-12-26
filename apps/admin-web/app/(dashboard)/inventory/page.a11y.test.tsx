/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import InventoryDashboardPage from './page';

const state = vi.hoisted(() => ({
  levels: { data: undefined as unknown, isLoading: false, isError: false },
  movements: { data: undefined as unknown, isLoading: false, isError: false },
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/hooks', () => ({
  useStockLevels: () => state.levels,
  useInventoryMovements: () => state.movements,
  useUnitsOfMeasure: () => ({ data: [{ id: 'u1', abbreviation: 'kg' }] }),
}));

const item = {
  inventoryProductId: 'p1',
  name: 'Brašno',
  sku: 'BR1',
  barcode: null,
  category: 'Suva roba',
  unitOfMeasureId: 'u1',
  isActive: true,
  onHand: '5',
  reorderLevel: '2',
  averageCostMinor: 1000,
};

beforeEach(() => {
  state.levels = { data: [item], isLoading: false, isError: false };
  state.movements = { data: [], isLoading: false, isError: false };
});

it('shows a dash, not 0, in the summary while loading or on error', () => {
  state.levels = { data: undefined, isLoading: false, isError: true };
  render(<InventoryDashboardPage />);
  expect(screen.getByText('Aktivnih artikala').nextElementSibling?.textContent).toBe('—');
  expect(screen.getByRole('alert').textContent).toContain('Greška');
});

it('announces loading with role=status', () => {
  state.levels = { data: undefined, isLoading: true, isError: false };
  render(<InventoryDashboardPage />);
  expect(screen.getByRole('status').textContent).toContain('Učitavanje');
});

it('has a captioned table with scoped headers', () => {
  render(<InventoryDashboardPage />);
  expect(screen.getByRole('table', { name: 'Stanje zaliha po artiklima' })).toBeTruthy();
  expect(screen.getAllByRole('columnheader').every((h) => h.getAttribute('scope') === 'col')).toBe(
    true
  );
});

it('labels the filter controls', () => {
  render(<InventoryDashboardPage />);
  for (const name of ['Status zalihe', 'Kategorija', 'Aktivnost artikla']) {
    expect(screen.getByRole('combobox', { name })).toBeTruthy();
  }
  expect(screen.getByRole('searchbox', { name: 'Pretraga artikala' })).toBeTruthy();
});

it('opens the item detail from a keyboard-reachable button inside a labelled dialog', () => {
  render(<InventoryDashboardPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Brašno' }));
  const dialog = screen.getByRole('dialog', { name: 'Brašno' });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
});

it('shows a movements error as an alert, not as "no movements"', () => {
  state.movements = { data: undefined, isLoading: false, isError: true };
  render(<InventoryDashboardPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Brašno' }));
  expect(screen.getByRole('alert').textContent).toContain('prometa');
  expect(screen.queryByText(/Nema zabeleženog prometa/)).toBeNull();
});
