import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { flag, create, update, products, noop } = vi.hoisted(() => ({
  noop: () => ({ mutateAsync: () => Promise.resolve(), isPending: false }),
  flag: { on: false },
  create: vi.fn((_data: Record<string, unknown>) => Promise.resolve({ id: 'new' })),
  update: vi.fn((_arg: { id: string; data: Record<string, unknown> }) => Promise.resolve()),
  products: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/cogsFlag', () => ({
  get COGS_ENABLED() {
    return flag.on;
  },
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock('@/hooks', () => ({
  useCategories: () => ({ isLoading: false, isError: false, data: [] }),
  useProducts: () => ({
    isLoading: false,
    isError: false,
    data: { data: products, meta: { total: products.length } },
  }),
  useCreateCategory: noop,
  useUpdateCategory: noop,
  useDeactivateCategory: noop,
  useDeleteCategory: noop,
  useUploadCategoryImage: noop,
  useCreateProduct: () => ({ mutateAsync: create, isPending: false }),
  useUpdateProduct: () => ({ mutateAsync: update, isPending: false }),
  useDeleteProduct: noop,
  useUploadProductImage: noop,
}));
vi.mock('@/hooks/useModifiers', () => ({
  useModifierGroups: () => ({ isLoading: false, isError: false, data: [] }),
  useSyncProductModifierGroups: noop,
  useCreateModifierGroup: noop,
  useUpdateModifierGroup: noop,
  useDeleteModifierGroup: noop,
  useAddModifier: noop,
  useUpdateModifier: noop,
  useDeleteModifier: noop,
}));

import CatalogPage from '../page';

function openNew() {
  render(<CatalogPage />);
  fireEvent.click(screen.getByRole('button', { name: /Novi proizvod/ }));
  fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Voda' } });
  fireEvent.change(screen.getByLabelText(/^Cena/), { target: { value: '2' } });
}
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));

describe('Ishod robe pri stornu u formi artikla', () => {
  beforeEach(() => {
    flag.on = false;
    products.length = 0;
    create.mockClear();
    update.mockClear();
  });

  it('flag isključen: polje se ne vidi i payload nema refundDisposition', async () => {
    openNew();
    expect(screen.queryByRole('group', { name: 'Ishod robe pri stornu' })).toBeNull();
    save();
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).not.toHaveProperty('refundDisposition');
  });

  it('flag uključen: podrazumevano je otpis i šalje se written_off', async () => {
    flag.on = true;
    openNew();
    const group = screen.getByRole('group', { name: 'Ishod robe pri stornu' });
    expect(group).toBeTruthy();
    expect((screen.getByRole('radio', { name: /Otpis/ }) as HTMLInputElement).checked).toBe(true);
    save();
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({ refundDisposition: 'written_off' });
  });

  it('flag uključen: izbor "Nazad na zalihu" šalje restocked', async () => {
    flag.on = true;
    openNew();
    fireEvent.click(screen.getByRole('radio', { name: /Nazad na zalihu/ }));
    save();
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({ refundDisposition: 'restocked' });
  });

  it('flag uključen: izmena učitava postojeću vrednost i šalje je u update-u', async () => {
    flag.on = true;
    products.push({
      id: 'p1',
      name: 'Voda',
      basePriceMinor: 200,
      currency: 'BAM',
      isActive: true,
      imageUrl: null,
      refundDisposition: 'restocked',
    });
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: /Uredi/ }));
    expect(
      (screen.getByRole('radio', { name: /Nazad na zalihu/ }) as HTMLInputElement).checked
    ).toBe(true);
    save();
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![0].data).toMatchObject({ refundDisposition: 'restocked' });
  });
});
