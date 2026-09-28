import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const list = vi.fn();
const create = vi.fn();
const reset = vi.fn();
const del = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listDemoTenants: (...a: unknown[]) => list(...a),
    createDemoTenant: (...a: unknown[]) => create(...a),
    resetDemoTenant: (...a: unknown[]) => reset(...a),
    deleteDemoTenant: (...a: unknown[]) => del(...a),
  },
}));

import DemoTenantsPage from '../page';
import { ApiError } from '@/lib/api-error';

const creds = {
  tenantId: 't1',
  name: 'Demo Restoran & Bar',
  locationId: 'l1',
  ownerEmail: 'marko@demo.rs',
  password: 'Demo!1234',
  demoSeededAt: '2026-09-27T15:30:00.000Z',
  employees: [{ code: 'EMP001', name: 'Marko Marković', role: 'Owner', pin: '1234' }],
};
const row = {
  id: 't1',
  name: 'Demo Restoran & Bar',
  slug: 'demo-ab12cd34',
  locationId: 'l1',
  demoSeededAt: '2026-09-27T15:30:00.000Z',
  demoSeedVersion: 1,
  createdAt: '2026-09-27T15:00:00.000Z',
};

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={client}>
      <DemoTenantsPage />
    </QueryClientProvider>
  );
  return { ...utils, client };
}

describe('DemoTenantsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([row]);
  });

  it('lists demo tenants with their last reset', async () => {
    renderPage();
    expect(await screen.findByText('Demo Restoran & Bar')).toBeInTheDocument();
    expect(screen.getAllByText(/Poslednji reset/i).length).toBeGreaterThan(0);
  });

  it('shows an empty state when there are no demo tenants', async () => {
    list.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('Još nema demo restorana')).toBeInTheDocument();
  });

  it('creates a demo and shows the credentials once, in a copyable panel', async () => {
    create.mockResolvedValue(creds);
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));
    expect(await screen.findByText('marko@demo.rs')).toBeInTheDocument();
    expect(screen.getByText('1234')).toBeInTheDocument();
    expect(screen.getByText(/neće biti ponovo prikazani/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kopiraj pristupne podatke' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Zatvori pristupne podatke' }));
    expect(screen.queryByText('marko@demo.rs')).not.toBeInTheDocument();
  });

  it('asks for confirmation before resetting and does not reset on cancel', async () => {
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Otkaži' }));
    expect(reset).not.toHaveBeenCalled();

    reset.mockResolvedValue(creds);
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Da, resetuj' }));
    await waitFor(() => expect(reset).toHaveBeenCalledWith('t1'));
    expect(await screen.findByText('marko@demo.rs')).toBeInTheDocument();
  });

  it('closes the confirm dialog on Escape without resetting', async () => {
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(reset).not.toHaveBeenCalled();
  });

  it('enables delete only after the exact name is typed', async () => {
    del.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Obriši Demo Restoran & Bar' }));
    const confirm = await screen.findByRole('button', { name: 'Trajno obriši' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Upišite naziv restorana'), {
      target: { value: 'Demo Restoran' },
    });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Upišite naziv restorana'), {
      target: { value: 'Demo Restoran & Bar' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(del).toHaveBeenCalledWith('t1'));
  });

  it('shows the server refusal message when a reset is rejected', async () => {
    reset.mockRejectedValue(
      new ApiError('Samo demo restoran može da se resetuje.', 409, '/demo-tenants/t1/reset')
    );
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Da, resetuj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Samo demo restoran može da se resetuje.'
    );
  });

  it.each([
    [
      'network',
      ApiError.network('/demo-tenants', new TypeError('Failed to fetch')),
      /Server nije dostupan/,
      /Failed to fetch/,
    ],
    ['401', new ApiError('HTTP 401', 401, '/demo-tenants'), /Prijavite se ponovo/, /HTTP 401$/],
    [
      '500',
      new ApiError('HTTP 500', 500, '/demo-tenants'),
      /Greška na serveru \(HTTP 500\)/,
      /^HTTP 500$/,
    ],
  ])(
    'shows Serbian text, not the raw message, for a %s failure',
    async (_k, err, shown, hidden) => {
      create.mockRejectedValue(err);
      renderPage();
      await screen.findByText('Demo Restoran & Bar');
      fireEvent.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(shown);
      expect(alert.textContent).not.toMatch(hidden);
    }
  );

  it('does not keep the credential response in the mutation cache', async () => {
    create.mockResolvedValue(creds);
    const { client } = renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));
    await screen.findByText('marko@demo.rs');
    await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  });
});
