import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { GuestRequestsPanel } from './GuestRequestsPanel';
import { useGuestRequestsStore, type GuestRequest } from '@/stores/guestRequests';
import { resetChimeForTests } from '@/utils/chime';

// Staff text follows the device language; pin Serbian so these assertions are deterministic.
Object.defineProperty(navigator, 'language', { value: 'sr-RS', configurable: true });

class SuspendedAudio {
  state = 'suspended';
  resume = () => Promise.resolve();
}

const req = (id: string, status: GuestRequest['status']): GuestRequest => ({
  id,
  locationId: 'l',
  tableId: 't',
  tableLabel: 'Sto 4',
  type: 'call_waiter',
  status,
  createdAt: '2026-09-26T10:00:00Z',
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Real render (not renderToStaticMarkup): that one reads the store's initial snapshot only.
function html(): string {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<GuestRequestsPanel tableId={null} onClose={() => {}} />));
  const out = host.innerHTML;
  act(() => root.unmount());
  return out;
}

describe('GuestRequestsPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChimeForTests();
    vi.stubGlobal('AudioContext', SuspendedAudio);
    useGuestRequestsStore.getState().reset();
    useGuestRequestsStore.setState({ closeUnavailable: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers Preuzeto for an open request and Gotovo for a taken one', () => {
    useGuestRequestsStore.getState().receiveCreated(req('a', 'open'));
    useGuestRequestsStore.getState().receiveAcknowledged('b', req('b', 'acknowledged'));
    const out = html();
    expect(out).toContain('Preuzeto');
    expect(out).toContain('Gotovo');
  });

  it('hides Gotovo once the server has said the feature is off', () => {
    useGuestRequestsStore.getState().receiveAcknowledged('b', req('b', 'acknowledged'));
    useGuestRequestsStore.setState({ closeUnavailable: true });
    expect(html()).not.toContain('Gotovo');
  });

  it('shows the connection state', () => {
    expect(html()).toContain('Osvežavanje na 15 s');
    useGuestRequestsStore.getState().setLive(true);
    expect(html()).toContain('Uživo');
  });

  it('asks for a tap while audio is suspended, unless the sound is off', () => {
    expect(html()).toContain('Dodirnite za zvuk');
    localStorage.setItem('pos.callWaiterSound', 'off');
    expect(html()).not.toContain('Dodirnite za zvuk');
  });
});
