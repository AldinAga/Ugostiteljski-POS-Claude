/** @author Ald1n <https://ald1n.com> */
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/hooks', () => ({
  useTerminalRequests: () => ({
    data: undefined,
    isLoading: true,
    isError: false,
    refetch: vi.fn(),
  }),
  useApproveTerminalRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRejectTerminalRequest: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import { PendingDevices } from './PendingDevices';

it('the loading line is a status message and readable in dark theme', () => {
  render(<PendingDevices locationId="loc" stations={[]} gatewayUrl={null} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('Učitavam uređaje koji čekaju');
  expect(status.className).toContain('dark:text-gray-400');
});
