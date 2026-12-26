/** @author Ald1n <https://ald1n.com> */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  danglingRefs,
  duplicateIds,
  textWithoutDarkVariant,
  unnamedControls,
} from './a11y-helpers';

vi.mock('@/hooks/useModules', () => ({
  useModules: () => ({
    isLoading: false,
    isError: false,
    data: { data: [{ key: 'a', name: 'Zalihe', effectiveState: true, effectiveReason: null }] },
  }),
}));
vi.mock('@/hooks/useLicenceStatus', () => ({
  useLicenceStatus: () => ({
    isLoading: false,
    isError: false,
    data: {
      state: 'VALID',
      currentPeriodEnd: new Date(Date.now() + 60 * 86_400_000).toISOString(),
      graceUntil: null,
      modules: [],
      limits: { locations: 5, devices: null },
      usage: { locations: 3, devices: 9 },
    },
  }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/env', () => ({ getSupportContact: () => '' }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ user: { permissions: ['tenancy.modules.manage'] } }),
}));
vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

import SubscriptionPage from '../licence/SubscriptionPage';
import StockCountScreen from '../stockcount/StockCountScreen';
import { apiClient } from '@/api/client';
import type { StockCount } from '@/types';

describe('Pretplata: pristupačnost', () => {
  it('controls named, progressbars named, ids unique, text has a dark variant', () => {
    const { container } = render(<SubscriptionPage />);
    expect(screen.getAllByRole('progressbar').length).toBeGreaterThan(0);
    expect(unnamedControls(container)).toEqual([]);
    expect(duplicateIds(container)).toEqual([]);
    expect(danglingRefs(container)).toEqual([]);
    expect(textWithoutDarkVariant(container)).toEqual([]);
  });
});

describe('Popis: pristupačnost', () => {
  it('every count input is named after its item, table has caption and scoped headers', async () => {
    (apiClient.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) =>
      url.startsWith('/inventory/stock-counts/')
        ? { id: 'c1', status: 'in_progress', lines: [] }
        : [
            { inventoryProductId: 'p1', name: 'Kafa', onHand: '5.000000' },
            { inventoryProductId: 'p2', name: 'Čaj', onHand: '2.000000' },
          ]
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <StockCountScreen
          tenantId="t1"
          count={{ id: 'c1', warehouseId: 'w1', status: 'in_progress' } as StockCount}
          warehouseName="Glavno"
          canEdit
          onBack={() => {}}
        />
      </QueryClientProvider>
    );
    await screen.findByLabelText('Izbrojano: Kafa');
    expect(unnamedControls(container)).toEqual([]);
    expect(duplicateIds(container)).toEqual([]);
    expect(textWithoutDarkVariant(container)).toEqual([]);
    expect(container.querySelector('table caption')).not.toBeNull();
    const heads = Array.from(container.querySelectorAll('th'));
    expect(heads.length).toBeGreaterThan(0);
    expect(heads.every((th) => th.getAttribute('scope') === 'col')).toBe(true);
  });
});
