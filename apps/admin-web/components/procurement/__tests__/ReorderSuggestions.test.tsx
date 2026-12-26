import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReorderReportItem } from '@/types';

const mutateAsync = vi.fn();
vi.mock('@/hooks', () => ({
  useCreatePurchaseOrder: () => ({ mutateAsync, isPending: false }),
  useStockLevels: () => ({
    data: [{ inventoryProductId: 'p1', averageCostMinor: '1250' }],
  }),
}));

import ReorderSuggestions from '../ReorderSuggestions';

afterEach(() => {
  cleanup();
  mutateAsync.mockReset();
});

const items = [
  {
    inventoryProductId: 'p1',
    name: 'Brašno',
    warehouseId: 'w1',
    onHand: 2,
    reorderLevel: 10,
    reorderQuantity: 8,
    needsReorder: true,
  },
] as ReorderReportItem[];

function setup(canCreate = true) {
  render(
    <ReorderSuggestions
      tenantId="t"
      items={items}
      suppliers={[{ id: 's1', name: 'Mlin' }]}
      warehouses={[{ id: 'w1', name: 'Glavno' }]}
      canCreate={canCreate}
    />
  );
}

describe('ReorderSuggestions', () => {
  it('kolona cene nema izmišljenu valutu', () => {
    setup();
    expect(screen.getByRole('columnheader', { name: 'Cena' })).toBeTruthy();
    expect(screen.queryByText(/RSD/)).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Artikal' })).toBeTruthy();
  });

  it('creates a draft from the selected row with suggested qty and prefilled price', async () => {
    mutateAsync.mockResolvedValue({ orderNumber: 4 });
    setup();
    fireEvent.click(screen.getByLabelText('Izaberi Brašno'));
    fireEvent.change(screen.getByLabelText('Dobavljač'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: /Napravi narudžbenicu/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Napravi nacrt' }));
    expect((await screen.findByRole('status')).textContent).toContain('#4');
    expect(mutateAsync).toHaveBeenCalledWith({
      tenantId: 't',
      supplierId: 's1',
      warehouseId: 'w1',
      lines: [{ inventoryProductId: 'p1', quantity: 8, unitCostMinor: 1250 }],
    });
  });

  it('asks for a supplier instead of posting', async () => {
    setup();
    fireEvent.click(screen.getByLabelText('Izaberi Brašno'));
    fireEvent.click(screen.getByRole('button', { name: /Napravi narudžbenicu/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('dobavljača');
    await waitFor(() => expect(mutateAsync).not.toHaveBeenCalled());
  });

  it('hides editing controls without the create permission', () => {
    setup(false);
    expect(screen.queryByLabelText('Izaberi Brašno')).toBeNull();
  });

  it('tabela ima ime i zaglavlja sa scope', () => {
    setup();
    expect(screen.getByRole('table', { name: 'Artikli ispod minimalne zalihe' })).toBeTruthy();
    for (const h of screen.getAllByRole('columnheader'))
      expect(h.getAttribute('scope')).toBe('col');
  });
});
