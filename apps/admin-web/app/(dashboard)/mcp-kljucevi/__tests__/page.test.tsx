import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

// Built at runtime and low-entropy on purpose: a literal key-shaped string trips the gitleaks scan.
const SECRET = 'mk_' + 'z'.repeat(43);

let allowed = true;
let listState: { data?: unknown[]; isLoading?: boolean; isError?: boolean; error?: unknown } = {};
const createKey = vi.fn();
const resetCreate = vi.fn();
const revokeKey = vi.fn();
const copy = vi.fn();

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ permissionsLoaded: true }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => allowed }));
vi.mock('@/lib/clipboard', () => ({
  copyText: (...a: unknown[]) => copy(...a),
  selectElementText: vi.fn(),
}));
vi.mock('@/hooks/useMcpKeys', () => ({
  useMcpKeys: () => ({ isLoading: false, isError: false, data: [], ...listState }),
  useCreateMcpKey: () => ({ mutateAsync: createKey, reset: resetCreate, isPending: false }),
  useRevokeMcpKey: () => ({ mutateAsync: revokeKey, isPending: false }),
}));

import McpKeysPage from '../page';

const FUTURE = '2099-01-01T00:00:00Z';
const PAST = '2001-01-01T00:00:00Z';
const row = (over: Record<string, unknown>) => ({
  id: 'k1',
  name: 'Asistent za meni',
  keyPrefix: 'abcd1234',
  scope: 'read',
  employeeId: 'e1',
  expiresAt: FUTURE,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: '2030-01-01T00:00:00Z',
  ...over,
});

beforeEach(() => {
  allowed = true;
  listState = {};
  createKey.mockReset();
  resetCreate.mockReset();
  revokeKey.mockReset();
  copy.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(cleanup);

describe('MCP keys page', () => {
  it('shows only a message and no form or list to someone without the permission', () => {
    allowed = false;
    render(<McpKeysPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/samo vlasnik/);
    expect(screen.queryByRole('button', { name: 'Napravi ključ' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('lists prefix, scope and status, and offers a revoke only for an active key', () => {
    listState = {
      data: [
        row({ id: 'a', name: 'Aktivan' }),
        row({ id: 'b', name: 'Istekao', expiresAt: PAST }),
        row({ id: 'c', name: 'Opozvan', revokedAt: '2030-02-01T00:00:00Z' }),
      ],
    };
    render(<McpKeysPage />);
    const table = screen.getByRole('table', { name: 'MCP ključevi' });
    expect(within(table).getAllByText('mk_abcd1234…')).toHaveLength(3);
    expect(within(table).getAllByText('Samo čitanje')).toHaveLength(3);
    expect(within(table).getByText('Aktivan', { selector: 'span' })).toBeTruthy();
    expect(within(table).getByText('Istekao', { selector: 'span' })).toBeTruthy();
    expect(within(table).getByText('Opozvan', { selector: 'span' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Opozovi ključ Aktivan' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Opozovi ključ Istekao' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Opozovi ključ Opozvan' })).toBeNull();
  });

  it('says that only the owner may see the keys when the server answers 403', () => {
    listState = { isError: true, error: Object.assign(new Error('Forbidden'), { status: 403 }) };
    render(<McpKeysPage />);
    expect(screen.getByText(/samo vlasnik restorana/)).toBeTruthy();
  });

  it('creates a key, shows it once with a copy button, and keeps it out of storage and the URL', async () => {
    createKey.mockResolvedValue({
      id: 'k9',
      key: SECRET,
      keyPrefix: 'zzzzzzzz',
      scope: 'write',
      expiresAt: FUTURE,
    });
    copy.mockResolvedValue(true);
    render(<McpKeysPage />);
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Asistent' } });
    fireEvent.click(screen.getByRole('radio', { name: /Čitanje i izmene/ }));
    fireEvent.change(screen.getByLabelText(/Važi dana/), { target: { value: '30' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Napravi ključ' }));
    });

    expect(createKey).toHaveBeenCalledWith({ name: 'Asistent', scope: 'write', expiresInDays: 30 });
    expect(screen.getByTestId('mcp-new-key').textContent).toBe(SECRET);
    expect(screen.getByText(/samo jednom/)).toBeTruthy();
    expect(screen.getByText(/predajte administratoru sistema bezbednim putem/)).toBeTruthy();
    // The scope copy names the destructive extras of "write".
    expect(document.body.textContent).toMatch(/deaktivira zaposlene koji nisu vlasnik/);
    expect(document.body.textContent).toMatch(/gasi sporedne module/);
    // The secret must not be kept by the mutation cache, in storage or in the address.
    expect(resetCreate).toHaveBeenCalled();
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);
    expect(window.location.href).not.toContain(SECRET);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Kopiraj ključ' }));
    });
    expect(copy).toHaveBeenCalledWith(SECRET);
    expect(screen.getByText('Kopirano.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sakrij ključ' }));
    expect(screen.queryByTestId('mcp-new-key')).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('tells the owner, for either scope, what no key may do since the money rule', () => {
    render(<McpKeysPage />);
    const form = screen.getByRole('group', { name: 'Opseg' }).textContent ?? '';
    for (const phrase of [
      'popust',
      'dodaje stavke na otvoren račun',
      'zatvara račun',
      'gasi module novca',
    ]) {
      expect(form).toContain(phrase);
    }
    // The write copy no longer promises discounts or switching off orders and payments.
    expect(form).not.toMatch(/popuste|porudžbine i plaćanja/);
    fireEvent.click(screen.getByRole('radio', { name: /Čitanje i izmene/ }));
    expect(screen.getByRole('group', { name: 'Opseg' }).textContent).toContain('zatvara račun');
  });

  it('refuses an empty name and a bad number of days without calling the server', async () => {
    render(<McpKeysPage />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Napravi ključ' }));
    });
    expect(createKey).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'X' } });
    fireEvent.change(screen.getByLabelText(/Važi dana/), { target: { value: '400' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Napravi ključ' }));
    });
    expect(createKey).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/od 1 do 365/);
  });

  it('asks before revoking, revokes on confirm and not on cancel', async () => {
    listState = { data: [row({ id: 'k1', name: 'Asistent za meni' })] };
    revokeKey.mockResolvedValue(undefined);
    render(<McpKeysPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Opozovi ključ Asistent za meni' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Odustani' }));
    await act(async () => {});
    expect(revokeKey).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Opozovi ključ Asistent za meni' }));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Opozovi ključ' }));
    });
    expect(revokeKey).toHaveBeenCalledWith('k1');
  });
});
