import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const { mutation } = vi.hoisted(() => ({
  mutation: () => ({ mutateAsync: () => Promise.resolve(), isPending: false }),
}));

vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock('@/hooks', () => ({
  useCategories: () => ({
    isLoading: false,
    isError: false,
    data: [{ id: 'c1', name: 'Pića', imageUrl: null }],
  }),
  useProducts: () => ({
    isLoading: false,
    isError: false,
    data: {
      data: [
        {
          id: 'p1',
          name: 'Kafa',
          basePriceMinor: 250,
          currency: 'BAM',
          isActive: true,
          imageUrl: null,
        },
      ],
      meta: { total: 1 },
    },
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

afterEach(() => {
  cleanup();
  resetLicenceState();
});

describe('catalog per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<CatalogPage />);
    const writes = [
      screen.getByRole('button', { name: /Nova kategorija/ }),
      screen.getByRole('button', { name: /Novi proizvod/ }),
      screen.getByRole('button', { name: 'Uredi kategoriju Pića' }),
      screen.getByRole('button', { name: 'Trajno obriši kategoriju Pića' }),
      screen.getByRole('button', { name: 'Uredi Kafa' }),
      screen.getByRole('button', { name: 'Trajno obriši Kafa' }),
    ];
    for (const b of writes) expect(isOff(b)).toBe(text !== null);
    // Reading stays usable: the category filter is not part of the lock.
    expect(isOff(screen.getByRole('button', { name: 'Pića' }))).toBe(false);
    if (text) expect(screen.getAllByTestId('write-lock-notice')[0].textContent).toMatch(text);
  });

  it('an open product dialog can still be closed after the licence lapses', () => {
    render(<CatalogPage />);
    fireEvent.click(screen.getByRole('button', { name: /Novi proizvod/ }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    const dialog = screen.getByRole('dialog', { name: 'Novi proizvod' });
    expect(isOff(screen.getByLabelText('Slika proizvoda'))).toBe(true);
    const save = Array.from(dialog.querySelectorAll('button[type="submit"]'))[0] as HTMLElement;
    expect(isOff(save)).toBe(true);
    const close = screen.getByRole('button', { name: 'Zatvori' });
    expect(isOff(close)).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
