import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  isOff,
  resetLicenceState,
} from '@/lib/__tests__/licenceStates';

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ permissionsLoaded: true }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/lib/clipboard', () => ({ copyText: vi.fn(), selectElementText: vi.fn() }));
vi.mock('@/hooks/useMcpKeys', () => ({
  useMcpKeys: () => ({
    isLoading: false,
    isError: false,
    data: [
      {
        id: 'k1',
        name: 'Asistent za meni',
        keyPrefix: 'abcd1234',
        scope: 'read',
        employeeId: 'e1',
        expiresAt: '2099-01-01T00:00:00Z',
        revokedAt: null,
        lastUsedAt: null,
        createdAt: '2030-01-01T00:00:00Z',
      },
    ],
  }),
  useCreateMcpKey: () => ({ mutateAsync: vi.fn(), reset: vi.fn(), isPending: false }),
  useRevokeMcpKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import McpKeysPage from '../page';

afterEach(resetLicenceState);

describe('MCP keys: creating and revoking per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<McpKeysPage />);
    const writes = [
      screen.getByRole('button', { name: 'Napravi ključ' }),
      screen.getByRole('button', { name: 'Opozovi ključ Asistent za meni' }),
    ];
    if (text) {
      writes.forEach((el) => expect(isOff(el)).toBe(true));
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    } else {
      writes.forEach((el) => expect(isOff(el)).toBe(false));
      expect(screen.queryByTestId('write-lock-notice')).toBeNull();
    }
  });
});
