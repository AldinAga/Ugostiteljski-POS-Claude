import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModifierGroup } from '@/types/modifiers';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { updateFn, deleteGroupFn, createFn } = vi.hoisted(() => ({
  updateFn: vi.fn(() => Promise.resolve()),
  deleteGroupFn: vi.fn(() => Promise.resolve()),
  createFn: vi.fn(() => Promise.resolve()),
}));

const GROUP: ModifierGroup = {
  id: 'g1',
  code: 'pecenost',
  name: 'Pečenost',
  minSelect: 0,
  maxSelect: 1,
  isRequired: false,
  displayOrder: 0,
  isActive: true,
  modifiers: [],
};

vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks/useModifiers', () => {
  const m = (fn: () => Promise<unknown>) => () => ({ mutateAsync: fn, isPending: false });
  const noop = m(() => Promise.resolve());
  return {
    useModifierGroups: () => ({ isLoading: false, isError: false, data: [GROUP] }),
    useCreateModifierGroup: m(createFn),
    useUpdateModifierGroup: m(updateFn),
    useDeleteModifierGroup: m(deleteGroupFn),
    useAddModifier: noop,
    useUpdateModifier: noop,
    useDeleteModifier: noop,
  };
});

import { ModifiersPanel } from '../ModifiersPanel';

describe('ModifiersPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Sakrij šalje PATCH isActive:false bez potvrde i bez brisanja', async () => {
    render(<ModifiersPanel />);
    fireEvent.click(screen.getByRole('button', { name: /^Sakrij/ }));
    await waitFor(() =>
      expect(updateFn).toHaveBeenCalledWith({ id: 'g1', data: { isActive: false } })
    );
    expect(deleteGroupFn).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Trajno obriši otvara dijalog; Odustani i Escape ne brišu, potvrda briše', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<ModifiersPanel />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: /Trajno obriši/ }));

    open();
    let dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/Pečenost/)).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Odustani' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Odustani' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    open();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(deleteGroupFn).not.toHaveBeenCalled();

    open();
    dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trajno obriši' }));
    await waitFor(() => expect(deleteGroupFn).toHaveBeenCalledWith('g1'));
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('sakrivena grupa se ne bledi opacity-jem (kontrast) i javlja stanje čitaču ekrana', () => {
    GROUP.isActive = false;
    GROUP.modifiers = [
      {
        id: 'm1',
        groupId: 'g1',
        name: 'Srednje',
        priceDeltaMinor: 0,
        isDefault: false,
        displayOrder: 0,
        isActive: false,
      },
    ];
    try {
      render(<ModifiersPanel />);
      const card = screen.getByRole('article', { name: 'Grupa Pečenost' });
      expect(card.className).not.toMatch(/opacity-/);
      const row = within(card).getByText('Srednje').closest('li') as HTMLElement;
      expect(row.className).not.toMatch(/opacity-/);
      const texts = within(card)
        .getAllByRole('status')
        .map((s) => s.textContent);
      expect(texts).toContain('Grupa Pečenost je sakrivena.');
      expect(texts).toContain('Opcija Srednje je sakrivena.');
    } finally {
      GROUP.isActive = true;
      GROUP.modifiers = [];
    }
  });

  it('min > max prikazuje grešku i ne šalje zahtev', () => {
    render(<ModifiersPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Nova grupa' }));
    const form = screen.getByRole('form', { name: 'Nova grupa modifikatora' });
    const set = (label: RegExp, v: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value: v } });
    set(/Naziv grupe/, 'Dodaci');
    set(/Šifra/, 'dodaci');
    set(/Najmanje/, '3');
    set(/Najviše/, '2');
    fireEvent.submit(form);
    expect(screen.getByRole('alert').textContent).toMatch(/ne može biti veći/);
    expect(createFn).not.toHaveBeenCalled();
  });

  it('izmena grupe: "Neograničeno" šalje maxSelect: null, a broj šalje broj', async () => {
    render(<ModifiersPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Uredi grupu Pečenost' }));
    const form = screen.getByRole('form', { name: 'Izmena grupe Pečenost' });
    const max = screen.getByLabelText('Najviše izbora') as HTMLInputElement;

    // Sporo slanje: forma se zatvara tek kad se zahtev razreši, što je realan slučaj na mreži.
    updateFn.mockImplementationOnce(() => new Promise((r) => setTimeout(r, 40)));
    fireEvent.click(screen.getByLabelText('Neograničeno'));
    expect(max.disabled).toBe(true);
    fireEvent.submit(form);
    await waitFor(() =>
      expect(updateFn).toHaveBeenCalledWith({
        id: 'g1',
        data: expect.objectContaining({ maxSelect: null }),
      })
    );

    updateFn.mockClear();
    // Forma se zatvara tek kad se zahtev razreši; dugme "Uredi" postoji tek posle toga.
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Izmena grupe Pečenost' })).toBeNull()
    );
    // Mock grupa ima maxSelect 1, pa se forma ponovo otvara sa isključenim "Neograničeno".
    fireEvent.click(screen.getByRole('button', { name: 'Uredi grupu Pečenost' }));
    fireEvent.change(screen.getByLabelText('Najviše izbora'), { target: { value: '4' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Izmena grupe Pečenost' }));
    await waitFor(() =>
      expect(updateFn).toHaveBeenCalledWith({
        id: 'g1',
        data: expect.objectContaining({ maxSelect: 4 }),
      })
    );
  });

  it('nova grupa: "Neograničeno" šalje maxSelect: null', async () => {
    render(<ModifiersPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Nova grupa' }));
    const set = (label: RegExp, v: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value: v } });
    set(/Naziv grupe/, 'Dodaci');
    set(/Šifra/, 'dodaci');
    fireEvent.click(screen.getByLabelText('Neograničeno'));
    fireEvent.submit(screen.getByRole('form', { name: 'Nova grupa modifikatora' }));
    await waitFor(() =>
      expect(createFn).toHaveBeenCalledWith(expect.objectContaining({ maxSelect: null }))
    );
  });
});
