import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';
import MagacinPage from './page';

const { ok, mut } = vi.hoisted(() => ({
  ok: (data: unknown) => ({ data, isLoading: false, isError: false }),
  mut: () => ({ mutateAsync: () => Promise.resolve(), isPending: false }),
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => true,
  useAnyPermission: () => true,
}));
vi.mock('@/hooks', () => ({
  useWarehouses: () =>
    ok([{ id: 'w1', name: 'Centralno', code: 'C1', type: 'storage', isActive: true }]),
  useCreateWarehouse: mut,
  useUpdateWarehouse: mut,
  useSuppliers: () => ok([{ id: 's1', name: 'Mlekara', code: 'M1', isActive: true }]),
  useCreateSupplier: mut,
  useUpdateSupplier: mut,
  useInventoryProducts: () =>
    ok({
      data: [
        {
          id: 'p1',
          name: 'Brašno',
          sku: 'B1',
          unitOfMeasureId: 'u1',
          purchasePriceMinor: 100,
          reorderLevel: null,
          isActive: true,
        },
      ],
    }),
  useCreateInventoryProduct: mut,
  useUpdateInventoryProduct: mut,
  useSetOpeningBalance: mut,
  useUnitsOfMeasure: () => ok([{ id: 'u1', name: 'Kilogram', abbreviation: 'kg' }]),
  useRecordAdjustment: mut,
  useRecordWastage: mut,
  useRecordTransfer: mut,
  useInventoryMovements: () => ok([]),
  useLocations: () => ok([]),
}));

afterEach(() => {
  cleanup();
  resetLicenceState();
});

const tab = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('magacin per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<MagacinPage />);
    const locked = text !== null;
    // The section switcher is reading and never locked.
    expect(isOff(screen.getByRole('button', { name: 'Dobavljači' }))).toBe(false);
    expect(isOff(screen.getByRole('button', { name: 'Novo skladište' }))).toBe(locked);
    expect(isOff(screen.getByRole('button', { name: 'Uredi Centralno' }))).toBe(locked);
    tab('Dobavljači');
    expect(isOff(screen.getByRole('button', { name: 'Novi dobavljač' }))).toBe(locked);
    expect(isOff(screen.getByRole('button', { name: 'Uredi Mlekara' }))).toBe(locked);
    tab('Artikli');
    expect(isOff(screen.getByRole('button', { name: 'Novi artikal' }))).toBe(locked);
    expect(isOff(screen.getByRole('button', { name: 'Uredi Brašno' }))).toBe(locked);
    expect(isOff(screen.getByRole('button', { name: 'Početno stanje Brašno' }))).toBe(locked);
    tab('Promet zaliha');
    expect(isOff(screen.getByLabelText('Artikal za korekciju'))).toBe(locked);
    if (text) expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    else expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });

  it('an open form and the opening-balance dialog can still be closed after the licence lapses', () => {
    render(<MagacinPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Novo skladište' }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByLabelText('Naziv'))).toBe(true);
    const close = screen.getByRole('button', { name: 'Zatvori' });
    expect(isOff(close)).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByLabelText('Naziv')).toBeNull();

    resetLicenceState();
    tab('Artikli');
    fireEvent.click(screen.getByRole('button', { name: 'Početno stanje Brašno' }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByLabelText('Količina na stanju'))).toBe(true);
    const cancel = screen.getByRole('button', { name: 'Otkaži' });
    expect(isOff(cancel)).toBe(false);
    fireEvent.click(cancel);
    expect(screen.queryByLabelText('Količina na stanju')).toBeNull();
  });
});
