import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

import Providers from '../../providers';
import DevicePage from '../page';

const KEY = 'uredjaj.v1';
const TOKEN = 'a'.repeat(64);
const STORED = { gatewayUrl: 'http://192.168.1.50:13200/kasa/', locatorToken: TOKEN };

const assign = vi.fn();
const originalLocation = window.location;

/** jsdom cannot navigate, so location becomes a recording stand-in. */
function stubLocation(hash = '') {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      pathname: '/uredjaj',
      search: '',
      hash,
      href: `https://pos.example.rs/uredjaj${hash}`,
      origin: 'https://pos.example.rs',
      assign,
    },
  });
}

function json(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  );
}

const fetchMock = vi.fn();
const calls = (suffix: string) =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix));

function toFragment(value: unknown) {
  return `#sacuvaj=${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
}

function submitCode(value: string) {
  fireEvent.change(screen.getByLabelText('Kod'), { target: { value } });
  fireEvent.submit(screen.getByRole('button', { name: 'Nastavi' }).closest('form')!);
}

beforeEach(() => {
  assign.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  window.localStorage.clear();
  stubLocation();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('Uredjaj start page', () => {
  it('a stored device asks where before redirecting', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    // The gateway moved to a new address; the stored path is kept.
    fetchMock.mockImplementation(() => json({ url: 'http://192.168.1.77:13200' }));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0][0]).split('#')[0]).toBe('http://192.168.1.77:13200/kasa/');
    expect(calls('/onboarding/devices/where')).toHaveLength(1);
    expect(JSON.parse(String(calls('/onboarding/devices/where')[0][1].body))).toEqual({
      locatorToken: TOKEN,
    });
  });

  it('on a new gateway origin hands the app its locator token and stores the new address', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => json({ url: 'http://192.168.1.77:13200' }));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    const [target, fragment] = String(assign.mock.calls[0][0]).split('#');
    expect(target).toBe('http://192.168.1.77:13200/kasa/');
    const match = /^preuzmi=([A-Za-z0-9_-]+)$/.exec(fragment ?? '');
    expect(match).not.toBeNull();
    expect(JSON.parse(Buffer.from(match![1], 'base64url').toString())).toEqual({
      locatorToken: TOKEN,
    });
    // The next visit compares against the new address, so it hands nothing over again.
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual({
      gatewayUrl: 'http://192.168.1.77:13200/kasa/',
      locatorToken: TOKEN,
    });
  });

  it('on the same gateway origin hands nothing over', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => json({ url: 'http://192.168.1.50:13200' }));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl));
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(STORED);
  });

  it('a new port on the same host is a new origin and hands the token over', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => json({ url: 'http://192.168.1.50:13300' }));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0][0])).toMatch(
      /^http:\/\/192\.168\.1\.50:13300\/kasa\/#preuzmi=/
    );
  });

  it('a device the cloud no longer knows (404) forgets the stored gateway and asks for a code', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    // locate.service.ts where(): NotFoundException for an unknown or revoked terminal.
    fetchMock.mockImplementation(() =>
      json({ statusCode: 404, message: 'Not Found', error: 'Not Found' }, 404)
    );

    render(<DevicePage />);

    expect(await screen.findByText('Unesite kod')).toBeTruthy();
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'Unauthorized'],
    [403, 'Forbidden'],
    [408, 'Request Timeout'],
  ])(
    'a %i from infrastructure keeps the stored device and falls back to its gateway',
    async (status, text) => {
      window.localStorage.setItem(KEY, JSON.stringify(STORED));
      fetchMock.mockImplementation(() => json({ statusCode: status, message: text }, status));

      render(<DevicePage />);

      await waitFor(() => expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl));
      expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(STORED);
    }
  );

  it('a 400 (malformed stored token) forgets the device like a 404', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => json({ statusCode: 400, message: 'Bad Request' }, 400));

    render(<DevicePage />);

    expect(await screen.findByText('Unesite kod')).toBeTruthy();
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it('a cloud fault (5xx) falls back to the stored gateway', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() =>
      json({ statusCode: 503, message: 'Service Unavailable' }, 503)
    );

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl));
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(STORED);
  });

  it('offline uses the stored gateway', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl));
  });

  it('a where that hangs falls back to the stored gateway after the time bound', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    // With the uplink unplugged a request neither succeeds nor fails; it only ends when aborted.
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
        })
    );

    render(<DevicePage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3900);
    });
    expect(assign).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl);
  });

  it('normalizes a typed code before locate', async () => {
    fetchMock.mockImplementation(() => json({ kind: 'none', reason: 'not_found' }));
    render(<DevicePage />);

    submitCode('k7qm 3xpa');

    await waitFor(() => expect(calls('/onboarding/locate')).toHaveLength(1));
    expect(JSON.parse(String(calls('/onboarding/locate')[0][1].body))).toEqual({
      code: 'K7QM3XPA',
    });
  });

  it('shows the not-found copy', async () => {
    fetchMock.mockImplementation(() => json({ kind: 'none', reason: 'not_found' }));
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    expect(await screen.findByText('Kod nije ispravan ili je istekao.')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows the no-gateway copy', async () => {
    fetchMock.mockImplementation(() => json({ kind: 'none', reason: 'no_gateway_seen' }));
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    expect(
      await screen.findByText(
        'Gateway nije pronađen. Na kasi otvorite adresu prikazanu u Upravljanju lokalom ili na nalepnici gateway-a.'
      )
    ).toBeTruthy();
  });

  it('a malformed code is rejected without calling the cloud', async () => {
    render(<DevicePage />);

    submitCode('abc');

    expect(await screen.findByText('Kod nije ispravan ili je istekao.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Tills and kitchen screens no longer pair with a typed code: the gateway no longer redeems one,
  // so this page must not send the device anywhere with it. It says how a device is added now.
  it('a till or kitchen-screen code says devices are added without a code, and goes nowhere', async () => {
    fetchMock.mockImplementation(() => json({ kind: 'terminal' }));
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    expect(
      await screen.findByText(
        'Uređaji se sada dodaju bez koda: na uređaju otvorite adresu sa nalepnice gateway-a.'
      )
    ).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('an older cloud answer that still carries a terminal address is not followed', async () => {
    fetchMock.mockImplementation(() =>
      json({ kind: 'terminal', url: 'http://192.168.1.50:13200/kasa/#kod=K7QM3XPA', stale: false })
    );
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    expect(await screen.findByText(/Uređaji se sada dodaju bez koda/)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('goes straight to a single gateway candidate', async () => {
    fetchMock.mockImplementation(() =>
      json({
        kind: 'gateway',
        candidates: [
          {
            url: 'http://192.168.1.50:13200/#kod=K7QM3XPA',
            hostname: 'KASA-1',
            announceId: 'x'.repeat(16),
            fingerprint: 'AB3D',
          },
        ],
      })
    );
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('http://192.168.1.50:13200/#kod=K7QM3XPA')
    );
  });

  it('lists several gateways with hostname and fingerprint and goes to the chosen one', async () => {
    fetchMock.mockImplementation(() =>
      json({
        kind: 'gateway',
        candidates: [
          {
            url: 'http://192.168.1.50:13200/#kod=K7QM3XPA',
            hostname: 'KASA-1',
            announceId: 'x'.repeat(16),
            fingerprint: 'AB3D',
          },
          {
            url: 'http://192.168.1.60:13200/#kod=K7QM3XPA',
            hostname: 'SANK-2',
            announceId: 'y'.repeat(16),
            fingerprint: 'ZZ9K',
          },
        ],
      })
    );
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    expect(await screen.findByText('Izaberite gateway')).toBeTruthy();
    expect(screen.getByText('AB3D')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /SANK-2/ }));
    expect(assign).toHaveBeenCalledWith('http://192.168.1.60:13200/#kod=K7QM3XPA');
    // The pick must never reach the authenticated select route from this page.
    expect(calls('/onboarding/locate/select')).toHaveLength(0);
  });

  it('sacuvaj fragment is stored and removed from the URL', async () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    stubLocation(toFragment(STORED));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(STORED.gatewayUrl));
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(STORED);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/uredjaj');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores a sacuvaj fragment that points outside the local network', async () => {
    stubLocation(toFragment({ gatewayUrl: 'https://evil.example.com/', locatorToken: TOKEN }));

    render(<DevicePage />);

    expect(await screen.findByText('Unesite kod')).toBeTruthy();
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it('stores and uses an https .local handback', async () => {
    const https = { gatewayUrl: 'https://kasa-1.local:13200/kasa/', locatorToken: TOKEN };
    stubLocation(toFragment(https));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(https.gatewayUrl));
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(https);
  });

  it('uses a where reply that is an https private address', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(STORED));
    fetchMock.mockImplementation(() => json({ url: 'https://192.168.1.77:13200' }));

    render(<DevicePage />);

    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0][0])).toMatch(
      /^https:\/\/192\.168\.1\.77:13200\/kasa\/#preuzmi=/
    );
  });

  it('refuses addresses the cloud would not accept (loopback, .lan, dotless, public)', async () => {
    for (const gatewayUrl of [
      'http://127.0.0.1:13200/',
      'http://kasa.lan/',
      'http://kasa/',
      'http://8.8.8.8/',
      'http://192.168.1.999/',
    ]) {
      stubLocation(toFragment({ gatewayUrl, locatorToken: TOKEN }));
      const { unmount } = render(<DevicePage />);
      expect(await screen.findByText('Unesite kod')).toBeTruthy();
      unmount();
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it('drops a candidate outside the local network and goes to the remaining one', async () => {
    fetchMock.mockImplementation(() =>
      json({
        kind: 'gateway',
        candidates: [
          {
            url: 'https://evil.example.com/#kod=K7QM3XPA',
            hostname: 'X',
            announceId: 'x'.repeat(16),
            fingerprint: 'AB3D',
          },
          {
            url: 'http://192.168.1.60:13200/#kod=K7QM3XPA',
            hostname: 'SANK-2',
            announceId: 'y'.repeat(16),
            fingerprint: 'ZZ9K',
          },
        ],
      })
    );
    render(<DevicePage />);

    submitCode('K7QM3XPA');

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('http://192.168.1.60:13200/#kod=K7QM3XPA')
    );
  });

  it('renders with no session and no network, and requests no /auth/me', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

    render(
      <Providers>
        <DevicePage />
      </Providers>
    );

    expect(await screen.findByText('Unesite kod')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/auth/me'))).toHaveLength(
      0
    );
  });
});
