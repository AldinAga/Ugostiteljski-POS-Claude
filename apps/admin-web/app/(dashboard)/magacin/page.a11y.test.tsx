/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import MagacinPage from './page';

type Q = { data: unknown; isLoading: boolean; isError: boolean };
const ok = (data: unknown): Q => ({ data, isLoading: false, isError: false });

const { mut, state } = vi.hoisted(() => ({
  mut: () => ({ mutateAsync: () => Promise.resolve() }),
  state: {
    warehouses: null as unknown as Q,
    suppliers: null as unknown as Q,
    products: null as unknown as Q,
    movements: null as unknown as Q,
  },
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => true,
  useAnyPermission: () => true,
}));
vi.mock('@/hooks', () => ({
  useWarehouses: () => state.warehouses,
  useCreateWarehouse: mut,
  useUpdateWarehouse: mut,
  useSuppliers: () => state.suppliers,
  useCreateSupplier: mut,
  useUpdateSupplier: mut,
  useInventoryProducts: () => state.products,
  useCreateInventoryProduct: mut,
  useUpdateInventoryProduct: mut,
  useSetOpeningBalance: mut,
  useUnitsOfMeasure: () => ok([{ id: 'u1', name: 'Kilogram', abbreviation: 'kg' }]),
  useRecordAdjustment: mut,
  useRecordWastage: mut,
  useRecordTransfer: mut,
  useInventoryMovements: () => state.movements,
  useLocations: () => ok([]),
}));

const warehouse = { id: 'w1', name: 'Centralno', code: 'C1', type: 'storage', isActive: true };
const supplier = { id: 's1', name: 'Mlekara', code: 'M1', isActive: true };
const product = {
  id: 'p1',
  name: 'Brašno',
  sku: 'B1',
  unitOfMeasureId: 'u1',
  purchasePriceMinor: 100,
  reorderLevel: null,
  isActive: true,
};

beforeEach(() => {
  state.warehouses = ok([warehouse]);
  state.suppliers = ok([supplier]);
  state.products = ok({ data: [product] });
  state.movements = ok([]);
});

const tab = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('exposes the active section with aria-pressed', () => {
  render(<MagacinPage />);
  expect(screen.getByRole('button', { name: 'Skladišta' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(screen.getByRole('button', { name: 'Dobavljači' }).getAttribute('aria-pressed')).toBe(
    'false'
  );
});

it('announces loading and shows a load error as an alert, never as empty', () => {
  state.warehouses = { data: undefined, isLoading: true, isError: false };
  const { unmount } = render(<MagacinPage />);
  expect(screen.getByRole('status').textContent).toContain('Učitavanje');
  unmount();
  state.warehouses = { data: undefined, isLoading: false, isError: true };
  render(<MagacinPage />);
  expect(screen.getByRole('alert').textContent).toContain('skladišta');
  expect(screen.queryByText(/Nema skladišta/)).toBeNull();
});

it('does not call a failed products load "no products"', () => {
  state.products = { data: undefined, isLoading: false, isError: true };
  render(<MagacinPage />);
  tab('Artikli');
  expect(screen.getByRole('alert').textContent).toContain('artikle');
  expect(screen.queryByText(/Nema artikala/)).toBeNull();
});

it('captions every table and scopes the headers', () => {
  render(<MagacinPage />);
  expect(screen.getByRole('table', { name: 'Skladišta' })).toBeTruthy();
  tab('Dobavljači');
  expect(screen.getByRole('table', { name: 'Dobavljači' })).toBeTruthy();
  tab('Artikli');
  expect(screen.getByRole('table', { name: 'Artikli' })).toBeTruthy();
  expect(screen.getAllByRole('columnheader').every((h) => h.getAttribute('scope') === 'col')).toBe(
    true
  );
});

it('names row actions after the row', () => {
  render(<MagacinPage />);
  expect(screen.getByRole('button', { name: 'Uredi Centralno' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Deaktiviraj Centralno' })).toBeTruthy();
  tab('Artikli');
  expect(screen.getByRole('button', { name: 'Uredi Brašno' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Početno stanje Brašno' })).toBeTruthy();
});

it('labels warehouse form fields and links invalid ones to the alert', () => {
  render(<MagacinPage />);
  tab('Novo skladište');
  for (const name of ['Naziv', 'Šifra']) expect(screen.getByRole('textbox', { name })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Tip skladišta' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Lokacija' })).toBeTruthy();
  fireEvent.submit(screen.getByRole('textbox', { name: 'Naziv' }).closest('form')!);
  const alert = screen.getByRole('alert');
  const naziv = screen.getByRole('textbox', { name: 'Naziv' });
  expect(naziv.getAttribute('aria-invalid')).toBe('true');
  expect(naziv.getAttribute('aria-describedby')).toBe(alert.id);
});

it('opens the opening-balance form as a labelled dialog', () => {
  render(<MagacinPage />);
  tab('Artikli');
  tab('Početno stanje Brašno');
  expect(screen.getByRole('dialog', { name: /Početno stanje/ })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Skladište' })).toBeTruthy();
});

it('labels the movement forms and marks only the failing field invalid', () => {
  render(<MagacinPage />);
  tab('Promet zaliha');
  expect(screen.getByRole('combobox', { name: 'Artikal za korekciju' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Filter po skladištu' })).toBeTruthy();
  const qty = screen.getByRole('spinbutton', { name: 'Količina' });
  fireEvent.submit(qty.closest('form')!);
  expect(screen.getByRole('alert').textContent).toContain('transfer');
  expect(qty.getAttribute('aria-invalid')).toBe('true');
  expect(
    screen.getByRole('spinbutton', { name: 'Promena' }).getAttribute('aria-invalid')
  ).toBeNull();
});

it('shows a movements load error as an alert, not as "no movements"', () => {
  state.movements = { data: undefined, isLoading: false, isError: true };
  render(<MagacinPage />);
  tab('Promet zaliha');
  expect(screen.getByRole('alert').textContent).toContain('promet');
  expect(screen.queryByText(/Nema zabeleženog prometa/)).toBeNull();
});
