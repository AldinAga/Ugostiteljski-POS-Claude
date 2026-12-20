/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import UnitsOfMeasurePage from './page';

const update = vi.fn();

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  useUnitsOfMeasure: () => ({
    data: [
      {
        id: 'unit',
        code: 'sqm',
        name: 'Kvadratni metar',
        abbreviation: 'm²',
        type: 'area',
        conversionFactorToBase: '0.001000',
      },
    ],
  }),
  useCreateUnitOfMeasure: () => ({}),
  useUpdateUnitOfMeasure: () => ({ mutateAsync: update }),
  useDeleteUnitOfMeasure: () => ({}),
}));

it('offers the five supported unit types and defaults to count for creation', () => {
  render(<UnitsOfMeasurePage />);
  fireEvent.click(screen.getByRole('button', { name: 'Nova jedinica mere' }));
  const type = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Tip' });
  expect(type.value).toBe('count');
  expect(Array.from(type.options, (option) => option.value)).toEqual([
    'weight',
    'volume',
    'count',
    'length',
    'other',
  ]);
});

it('formats the factor and preserves an unfamiliar type when editing a unit', async () => {
  render(<UnitsOfMeasurePage />);
  expect(screen.getByRole('cell', { name: '0,001' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: 'area' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Uredi Kvadratni metar' }));
  // Raw DB value was "0.001000"; the edit field must not show the trailing zeros.
  expect(screen.getByPlaceholderText<HTMLInputElement>('Faktor konverzije').value).toBe('0.001');
  expect(screen.queryByRole('combobox', { name: 'Tip' })).toBeNull();
  expect(screen.getByText('Tip: area')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj izmene' }));
  expect(update).toHaveBeenCalledWith({
    id: 'unit',
    tenantId: 'tenant',
    data: { name: 'Kvadratni metar', abbreviation: 'm²', conversionFactorToBase: 0.001 },
  });
  await screen.findByRole('button', { name: 'Nova jedinica mere' });
});
