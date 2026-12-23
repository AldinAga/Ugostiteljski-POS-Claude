import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ReceivePurchaseOrderDialog from '../ReceivePurchaseOrderDialog';
import { procurementErrorMessage } from '@/lib/procurementMessages';
import type { PurchaseOrder } from '@/types';

afterEach(cleanup);

const order = {
  id: 'po1',
  orderNumber: 7,
  warehouseId: 'w1',
  status: 'partially_received',
  lines: [
    { id: 'l1', lineNumber: 1, description: 'Brašno', quantity: '10', receivedQuantity: '4' },
    { id: 'l2', lineNumber: 2, description: 'Ulje', quantity: '5', receivedQuantity: '0' },
  ],
} as unknown as PurchaseOrder;

function setup(over = {}) {
  const onSubmit = vi.fn();
  render(
    <ReceivePurchaseOrderDialog
      order={order}
      warehouses={[]}
      pending={false}
      onClose={vi.fn()}
      onSubmit={onSubmit}
      {...over}
    />
  );
  return onSubmit;
}

describe('ReceivePurchaseOrderDialog', () => {
  it('defaults to the remaining quantity and sends a partial receipt', () => {
    const onSubmit = setup();
    expect((screen.getByLabelText('Primljeno sada: Brašno') as HTMLInputElement).value).toBe('6');
    fireEvent.change(screen.getByLabelText('Primljeno sada: Brašno'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Primljeno sada: Ulje'), { target: { value: '0' } });
    fireEvent.click(screen.getByText('Potvrdi prijem'));
    expect(onSubmit).toHaveBeenCalledWith({ warehouseId: 'w1', receivedByLine: { l1: 2 } });
  });

  it('rejects more than the remaining quantity', () => {
    const onSubmit = setup();
    fireEvent.change(screen.getByLabelText('Primljeno sada: Brašno'), { target: { value: '7' } });
    fireEvent.submit(screen.getByRole('dialog'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('između 0 i 6');
  });

  it('shows the API error in an alert', () => {
    setup({ error: 'Greška' });
    expect(screen.getByRole('alert').textContent).toBe('Greška');
  });
});

describe('procurementErrorMessage', () => {
  it('translates 409', () => {
    const err = Object.assign(new Error('Purchase order cannot be received'), { status: 409 });
    expect(procurementErrorMessage(err, 'x')).toBe(
      'Narudžbenica više nije u stanju koje dozvoljava prijem.'
    );
  });
});

describe('ReceivePurchaseOrderDialog: tabela', () => {
  it('ima ime tabele i zaglavlja kolona sa scope', () => {
    setup();
    expect(screen.getByRole('table', { name: 'Stavke narudžbenice' })).toBeTruthy();
    for (const h of screen.getAllByRole('columnheader'))
      expect(h.getAttribute('scope')).toBe('col');
  });
});
