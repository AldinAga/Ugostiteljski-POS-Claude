import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const rows = [
  {
    locationId: 'a',
    locationName: 'Alfa',
    revenue: 100,
    orderCount: 5,
    averageTicket: 20,
    revenueChangePct: '+5%',
  },
  {
    locationId: 'b',
    locationName: 'Beta',
    revenue: 300,
    orderCount: 3,
    averageTicket: 100,
    revenueChangePct: '-2%',
  },
];

vi.mock('@/hooks', () => ({
  useOwnerDashboard: () => ({ data: { byLocation: rows }, isLoading: false, isError: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import LocationsComparePage from '../page';

describe('locations compare table', () => {
  it('exposes aria-sort and row headers, and updates on click', () => {
    render(<LocationsComparePage />);
    const revenue = screen.getByRole('columnheader', { name: /Promet danas/ });
    expect(revenue.getAttribute('aria-sort')).toBe('descending');
    const orders = screen.getByRole('columnheader', { name: /Broj narudžbina/ });
    expect(orders.getAttribute('aria-sort')).toBe('none');
    expect(screen.getByRole('rowheader', { name: /Beta/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Sortiraj po: Broj narudžbina/ }));
    expect(
      screen.getByRole('columnheader', { name: /Broj narudžbina/ }).getAttribute('aria-sort')
    ).toBe('descending');
    expect(revenue.getAttribute('aria-sort')).toBe('none');
  });

  it('shows money in dinars ("din."), not RSD', () => {
    render(<LocationsComparePage />);
    expect(screen.getByText('300,00 din.')).toBeTruthy();
    expect(screen.queryByText(/RSD/)).toBeNull();
  });
});
