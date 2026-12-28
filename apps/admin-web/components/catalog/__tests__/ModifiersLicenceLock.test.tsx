import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ModifierGroup } from '@/types/modifiers';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const GROUP: ModifierGroup = {
  id: 'g1',
  code: 'pecenost',
  name: 'Pečenost',
  minSelect: 0,
  maxSelect: 1,
  isRequired: false,
  displayOrder: 0,
  isActive: true,
  modifiers: [
    {
      id: 'm1',
      name: 'Srednje',
      priceDeltaMinor: 0,
      isDefault: false,
      isActive: true,
      displayOrder: 0,
    },
  ],
} as unknown as ModifierGroup;

vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks/useModifiers', () => {
  const m = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useModifierGroups: () => ({ isLoading: false, isError: false, data: [GROUP] }),
    useCreateModifierGroup: m,
    useUpdateModifierGroup: m,
    useDeleteModifierGroup: m,
    useAddModifier: m,
    useUpdateModifier: m,
    useDeleteModifier: m,
  };
});

import { ModifiersPanel } from '../ModifiersPanel';

afterEach(() => {
  cleanup();
  resetLicenceState();
});

describe('modifiers per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<ModifiersPanel />);
    const buttons = [
      screen.getByRole('button', { name: /Nova grupa/ }),
      screen.getByRole('button', { name: 'Uredi grupu Pečenost' }),
      screen.getByRole('button', { name: /^Sakrij\s*grupu Pečenost/ }),
      screen.getByRole('button', { name: /^Trajno obriši\s*grupu Pečenost/ }),
      screen.getByRole('button', { name: 'Uredi opciju Srednje' }),
      screen.getByRole('button', { name: /^Nova opcija/ }),
    ];
    for (const b of buttons) expect(isOff(b)).toBe(text !== null);
    if (text) expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    else expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });

  it('an open group form can still be cancelled after the licence lapses', () => {
    render(<ModifiersPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Nova grupa/ }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByLabelText('Naziv grupe'))).toBe(true);
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj grupu' }))).toBe(true);
    const cancel = screen.getByRole('button', { name: 'Otkaži' });
    expect(isOff(cancel)).toBe(false);
    fireEvent.click(cancel);
    expect(screen.queryByLabelText('Naziv grupe')).toBeNull();
  });
});
