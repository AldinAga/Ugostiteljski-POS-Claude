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
  return render(
    <QueryClientProvider client={client}>
      <DemoTenantsPage />
    </QueryClientProvider>
  );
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
    reset.mockRejectedValue(new Error('Samo demo restoran može da se resetuje.'));
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Da, resetuj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Samo demo restoran može da se resetuje.'
    );
  });
});
