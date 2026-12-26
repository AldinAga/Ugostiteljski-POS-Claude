/** @author Ald1n <https://ald1n.com> */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  danglingRefs,
  duplicateIds,
  textWithoutDarkVariant,
  unnamedControls,
} from './a11y-helpers';

const thresholdQuery = vi.fn();
vi.mock('@/hooks', () => ({
  useLocations: () => ({
    data: [
      { id: 'l1', name: 'Centar' },
      { id: 'l2', name: 'Novi Beograd' },
    ],
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useStornoThreshold', () => ({
  useStornoThreshold: () => thresholdQuery(),
  useSaveStornoThreshold: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/components/PermissionGate', () => ({ useAnyPermission: () => true }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't1' } }),
}));

import { StornoThresholdSection } from '../settings/StornoThresholdSection';

const data = {
  locationId: 'l1',
  thresholdMinor: 150000,
  version: 2,
  appliedVersion: null,
  appliedThresholdMinor: null,
  appliedAt: null,
  updatedAt: null,
  updatedBy: null,
};

beforeEach(() => {
  thresholdQuery.mockReturnValue({ data, isLoading: false, isError: false });
});

describe('Prag storna: pristupačnost', () => {
  it('every control is named, ids are unique, refs resolve, text has a dark variant', () => {
    const { container } = render(<StornoThresholdSection />);
    expect(unnamedControls(container)).toEqual([]);
    expect(duplicateIds(container)).toEqual([]);
    expect(danglingRefs(container)).toEqual([]);
    expect(textWithoutDarkVariant(container)).toEqual([]);
    expect(screen.getByRole('region', { name: 'Prag storna' })).toBeTruthy();
  });

  it('a validation error is an alert that the input points at (not only aria-invalid)', () => {
    const { container } = render(<StornoThresholdSection />);
    const input = screen.getByLabelText('Prag u dinarima (din.)');
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    const alert = screen.getByRole('alert');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = (input.getAttribute('aria-describedby') ?? '').split(/\s+/);
    expect(alert.id).not.toBe('');
    expect(described).toContain(alert.id);
    expect(described).toContain('storno-threshold-hint'); // the hint stays
    expect(danglingRefs(container)).toEqual([]);
  });
});
