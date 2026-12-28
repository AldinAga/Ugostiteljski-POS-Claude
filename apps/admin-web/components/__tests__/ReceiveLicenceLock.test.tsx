import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';
import ReceivePurchaseOrderDialog from '../ReceivePurchaseOrderDialog';
import type { PurchaseOrder } from '@/types';

const order = {
  id: 'po1',
  orderNumber: 7,
  warehouseId: 'w1',
  status: 'partially_received',
  lines: [
    { id: 'l1', lineNumber: 1, description: 'Brašno', quantity: '10', receivedQuantity: '4' },
  ],
} as unknown as PurchaseOrder;

function setup() {
  const onSubmit = vi.fn();
  const onClose = vi.fn();
  render(
    <ReceivePurchaseOrderDialog
      order={order}
      warehouses={[]}
      pending={false}
      onClose={onClose}
      onSubmit={onSubmit}
    />
  );
  return { onSubmit, onClose };
}

afterEach(() => {
  cleanup();
  resetLicenceState();
});

describe('receiving goods per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    const { onSubmit, onClose } = setup();
    const confirm = screen.getByRole('button', { name: 'Potvrdi prijem' });
    const cancel = screen.getByRole('button', { name: 'Odustani' });
    // Leaving the dialog is never locked.
    expect(isOff(cancel)).toBe(false);
    if (text) {
      expect(isOff(confirm)).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      fireEvent.click(confirm);
      expect(onSubmit).not.toHaveBeenCalled();
    } else {
      expect(isOff(confirm)).toBe(false);
      fireEvent.click(confirm);
      expect(onSubmit).toHaveBeenCalledOnce();
    }
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('a licence that lapses while the dialog is open turns the confirm off but not Odustani', () => {
    const { onClose } = setup();
    const confirm = screen.getByRole('button', { name: 'Potvrdi prijem' });
    expect(isOff(confirm)).toBe(false);
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(confirm)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Odustani' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
