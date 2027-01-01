import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => ({ state: { error: false } }));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't1' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({
  PageHeader: ({ title, actions }: { title: string; actions?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
}));
vi.mock('@/hooks', () => ({
  useInventoryProducts: () => ({
    isLoading: false,
    isError: state.error,
    data: {
      data: [
        {
          id: 'i1',
          name: 'Brašno',
          sku: 'BR-1',
          category: null,
          unitOfMeasureId: 'u1',
          purchasePriceMinor: 123450,
          defaultCostMinor: 0,
          reorderLevel: '5',
          isActive: true,
        },
      ],
    },
  }),
  useUnitsOfMeasure: () => ({ data: [{ id: 'u1', name: 'Kilogram', abbreviation: 'kg' }] }),
  useCreateInventoryProduct: () => ({ mutateAsync: vi.fn() }),
  useUpdateInventoryProduct: () => ({ mutateAsync: vi.fn() }),
}));

import ItemsPage from './page';

afterEach(() => {
  cleanup();
  state.error = false;
});

describe('ItemsPage', () => {
  it('zaglavlja kolona imaju scope=col', () => {
    render(<ItemsPage />);
    const heads = screen.getAllByRole('columnheader');
    expect(heads.length).toBeGreaterThan(0);
    for (const h of heads) expect(h.getAttribute('scope')).toBe('col');
  });

  it('nabavna cena nema oznaku valute, jer artikal nema valutu', () => {
    render(<ItemsPage />);
    expect(screen.getByText('1.234,50')).toBeTruthy();
  });

  it('koristi srpski „artikal“ i „Sačuvaj izmene“', () => {
    render(<ItemsPage />);
    expect(screen.getByRole('button', { name: 'Novi artikal' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Uredi Brašno' }));
    expect(screen.getByRole('button', { name: 'Sačuvaj izmene' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/artikl|Spremi/);
  });

  it('polja forme imaju pristupačna imena i cilj dodira od najmanje 40px', () => {
    render(<ItemsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uredi Brašno' }));
    const form = document.querySelector('form') as HTMLFormElement;
    for (const name of ['Naziv', 'SKU', 'Nabavna cena', 'Podrazumevani trošak']) {
      const el = within(form).getByLabelText(name);
      expect(el.className).toMatch(/\bmin-h-11\b/);
    }
    expect((within(form).getByLabelText('Nabavna cena') as HTMLInputElement).value).toBe('1234.50');
  });

  it('posle uspešnog čuvanja zatvara formu i ne prikazuje lažnu grešku', async () => {
    render(<ItemsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uredi Brašno' }));
    // The reset after the await used event.currentTarget, which React nulls by then: a saved
    // article looked like a failed save and the owner would retry it.
    await act(async () => {
      fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    });
    expect(document.querySelector('form')).toBeNull();
    // The error sits inside the form, so it only shows when the form is opened again.
    fireEvent.click(screen.getByRole('button', { name: 'Novi artikal' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('greška učitavanja je role=alert, ne „nema artikala“', () => {
    state.error = true;
    render(<ItemsPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/Nije moguće učitati/);
    expect(screen.queryByText(/Nema artikala/)).toBeNull();
  });
});
