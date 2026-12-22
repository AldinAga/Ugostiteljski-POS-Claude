import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/client', () => ({ api, default: {} }));
vi.mock('./AuthProvider', () => ({ useAuth: () => ({ logout: vi.fn() }) }));

import { Header } from './Header';
import { useSettingsStore } from '@/stores/settingsStore';

function renderHeader() {
  return render(
    <MemoryRouter>
      <Header />
    </MemoryRouter>
  );
}

function enterPin(pin: string) {
  fireEvent.change(screen.getByLabelText('PIN menadžera'), { target: { value: pin } });
  fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
}

beforeEach(() => {
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  api.post.mockReset();
  useSettingsStore.setState({ kitchenStationId: 'st-1', locationId: 'loc-1' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Header behind the gateway', () => {
  it('offers Promeni stanicu and Odveži ekran instead of a logout', () => {
    renderHeader();
    expect(screen.getByRole('button', { name: 'Promeni stanicu' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Odveži ekran' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Odjava' })).not.toBeInTheDocument();
  });

  it('keeps the station until a manager PIN is allowed', async () => {
    api.post.mockResolvedValue({ allowed: false });
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Promeni stanicu' }));

    enterPin('1111');

    await screen.findByText('Ovaj PIN nema dozvolu za ovu radnju.');
    expect(useSettingsStore.getState().kitchenStationId).toBe('st-1');
  });

  it('Odveži ekran also drops the saved boards, and only those', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    localStorage.setItem('kds_board_cache:t-1:l1:s1', '{}');
    localStorage.setItem('till_other', 'keep');
    api.post.mockResolvedValue({ allowed: true });
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Odveži ekran' }));
    enterPin('2222');
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(localStorage.getItem('kds_board_cache:t-1:l1:s1')).toBeNull();
    expect(localStorage.getItem('till_other')).toBe('keep');
    localStorage.removeItem('till_other');
    vi.unstubAllGlobals();
  });

  it('forgets the station once the PIN is allowed', async () => {
    api.post.mockResolvedValue({ allowed: true });
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Promeni stanicu' }));

    enterPin('2222');

    await waitFor(() => expect(useSettingsStore.getState().kitchenStationId).toBeNull());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
