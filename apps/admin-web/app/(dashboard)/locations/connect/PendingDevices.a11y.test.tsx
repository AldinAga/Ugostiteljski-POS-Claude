/** @author Ald1n <https://ald1n.com> */
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

let loading = true;
vi.mock('@/hooks', () => ({
  useTerminalRequests: () => ({
    data: loading
      ? undefined
      : [
          {
            id: 'req-1',
            deviceType: 'kds',
            suggestedName: 'Kuhinja 1',
            verificationCode: '482173',
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            duplicateCode: false,
          },
        ],
    isLoading: loading,
    isError: false,
    refetch: vi.fn(),
  }),
  useApproveTerminalRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRejectTerminalRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import { PendingDevices } from './PendingDevices';

it('the loading line is a status message and readable in dark theme', () => {
  loading = true;
  render(<PendingDevices locationId="loc" stations={[]} gatewayUrl={null} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('Učitavam uređaje koji čekaju');
  expect(status.className).toContain('dark:text-gray-400');
});

it('a waiting request has no muted text without a dark variant', () => {
  loading = false;
  const { container } = render(<PendingDevices locationId="loc" stations={[]} gatewayUrl={null} />);
  const muted = Array.from(container.querySelectorAll('[class*="text-gray-500"]'));
  expect(muted.length).toBeGreaterThan(1);
  for (const el of muted) expect(el.className).toContain('dark:text-gray-400');
});
