import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

const CATEGORIES = [{ id: 'c1', name: 'Pića', imageUrl: null }];
const PRODUCTS = [
  { id: 'p1', name: 'Kafa', basePriceMinor: 250, currency: 'BAM', isActive: true, imageUrl: null },
  {
    id: 'p2',
    name: 'Pljeskavica',
    basePriceMinor: 123450,
    currency: 'RSD',
    isActive: true,
    imageUrl: null,
  },
];

const { state, mutation } = vi.hoisted(() => ({
  state: { error: false },
  mutation: () => ({ mutateAsync: () => Promise.resolve(), isPending: false }),
}));

vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock('@/hooks', () => ({
  useCategories: () => ({ isLoading: false, isError: state.error, data: CATEGORIES }),
  useProducts: () => ({
    isLoading: false,
    isError: state.error,
    data: { data: PRODUCTS, meta: { total: 1 } },
  }),
  useCreateCategory: mutation,
  useUpdateCategory: mutation,
  useDeactivateCategory: mutation,
  useDeleteCategory: mutation,
  useUploadCategoryImage: mutation,
  useCreateProduct: mutation,
  useUpdateProduct: mutation,
  useDeleteProduct: mutation,
  useUploadProductImage: mutation,
}));

vi.mock('@/hooks/useModifiers', () => ({
  useModifierGroups: () => ({ isLoading: false, isError: false, data: [] }),
  useSyncProductModifierGroups: mutation,
  useCreateModifierGroup: mutation,
  useUpdateModifierGroup: mutation,
  useDeleteModifierGroup: mutation,
  useAddModifier: mutation,
  useUpdateModifier: mutation,
  useDeleteModifier: mutation,
}));

import CatalogPage from '../page';

describe('CatalogPage pristupačnost', () => {
  it('ikonska dugmad imaju aria-label sa nazivom stavke', () => {
    render(<CatalogPage />);
    expect(screen.getByRole('button', { name: 'Deaktiviraj kategoriju Pića' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Trajno obriši kategoriju Pića' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Trajno obriši Kafa' })).toBeTruthy();
  });

  it('filter kategorija izlaže aria-pressed', () => {
    render(<CatalogPage />);
    const group = screen.getByRole('group', { name: 'Filter po kategoriji' });
    const all = within(group).getByRole('button', { name: 'Sve' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(group).getByRole('button', { name: 'Pića' }));
    expect(all.getAttribute('aria-pressed')).toBe('false');
  });

  it('modal ima naziv preko aria-labelledby i označeno polje za sliku', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: /Novi proizvod/ }));
    expect(screen.getByRole('dialog', { name: 'Novi proizvod' })).toBeTruthy();
    expect(screen.getByLabelText('Slika proizvoda')).toBeTruthy();
  });

  it('modal proizvoda prebacuje fokus unutra, drži Tab u krugu, Escape zatvara i vraća fokus', () => {
    render(<CatalogPage />);
    const opener = screen.getByRole('button', { name: /Novi proizvod/ });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Novi proizvod' });
    expect(dialog.contains(document.activeElement)).toBe(true);

    const buttons = within(dialog).getAllByRole('button');
    const last = buttons[buttons.length - 1];
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(last);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('dugme Zatvori u modalu ima cilj dodira od najmanje 44px', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: /Novi proizvod/ }));
    const close = within(screen.getByRole('dialog')).getByRole('button', { name: 'Zatvori' });
    expect(close.className).toMatch(/\bh-11\b/);
    expect(close.className).toMatch(/\bw-11\b/);
  });

  it('greška učitavanja ima role=alert', () => {
    state.error = true;
    render(<CatalogPage />);
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    state.error = false;
  });

  it('cena RSD se prikazuje kao „1.234,50 din.“, druga valuta zadržava šifru', () => {
    render(<CatalogPage />);
    expect(screen.getByText('1.234,50 din.')).toBeTruthy();
    expect(screen.getByText('2,50 BAM')).toBeTruthy();
  });

  it('forma proizvoda: polje cene je u din., a izmena puni tačnu vrednost', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uredi Pljeskavica' }));
    const price = within(screen.getByRole('dialog')).getByLabelText(
      'Cena (din.)'
    ) as HTMLInputElement;
    expect(price.value).toBe('1234.50');
  });

  it('forma BAM proizvoda ne piše „din.“ nego BAM, a izmena puni tačnu vrednost', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uredi Kafa' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByLabelText('Cena (din.)')).toBeNull();
    expect((dialog.getByLabelText('Cena (BAM)') as HTMLInputElement).value).toBe('2.50');
  });

  it('novi proizvod nema BAM kao podrazumevanu valutu', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: /Novi proizvod/ }));
    expect(within(screen.getByRole('dialog')).getByLabelText('Cena (din.)')).toBeTruthy();
  });

  it('ikonska dugmad na kartici imaju cilj dodira od najmanje 44px', () => {
    render(<CatalogPage />);
    const edit = screen.getByRole('button', { name: 'Uredi Kafa' });
    expect(edit.className).toMatch(/\bh-11\b/);
    expect(edit.className).toMatch(/\bw-11\b/);
    const del = screen.getByRole('button', { name: 'Trajno obriši Kafa' });
    expect(del.className).toMatch(/\bh-11\b/);
  });
});
