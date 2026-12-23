/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axios, { AxiosError } from 'axios';

import { RedeemPage } from './RedeemPage';
import { setLang, translate, type Lang } from '@/i18n';
import { useSessionStore } from '@/stores/session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, { status, data } as never);
}

const roots: Array<{ unmount: () => void }> = [];

async function scan() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/t/qr-token']}>
        <Routes>
          <Route path="/t/:token" element={<RedeemPage />} />
          <Route path="/meni" element={<p data-testid="menu">menu</p>} />
        </Routes>
      </MemoryRouter>
    );
  });
  return host;
}

beforeEach(() => {
  document.body.innerHTML = '';
  setLang('sr');
  useSessionStore.setState({ session: null });
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  vi.restoreAllMocks();
});

// A guest who scans the QR of a restaurant whose licence is blocked must
// get the neutral "not available, ask the staff" page, not "scanning failed, try again" (a retry
// can never help) and not a word about the licence.
describe('QR scan when the licence refuses the session', () => {
  it.each([
    ['licence_blocked', { code: 'licence_blocked', reason: 'suspended' }],
    ['no_entitlement', { code: 'no_entitlement' }],
    ['unknown code', { code: 'something_new' }],
  ])('402 %s shows the unavailable page', async (_name, body) => {
    vi.spyOn(axios, 'post').mockRejectedValue(httpError(402, { statusCode: 402, ...body }));
    const host = await scan();
    expect(host.querySelector('[data-testid="unavailable-notice"]')).not.toBeNull();
    expect(host.textContent).not.toContain(translate('sr', 'redeem.failed'));
    expect(host.textContent).not.toMatch(/licen|pretplat|subscription/i);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not show the blocked page for a genuine expiry (menu stays readable)', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(
      httpError(402, { code: 'subscription_expired', reason: 'expired' })
    );
    const host = await scan();
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
  });

  it('shows the page in every language', async () => {
    for (const lang of ['sr', 'en', 'de'] as Lang[]) {
      document.body.innerHTML = '';
      setLang(lang);
      vi.spyOn(axios, 'post').mockRejectedValue(httpError(402, { code: 'licence_blocked' }));
      const host = await scan();
      expect(host.textContent).toContain(translate(lang, 'unavailable.title'));
      expect(host.textContent).not.toContain(translate(lang, 'redeem.failed'));
    }
  });

  it('keeps the retry message for a plain network or server failure', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(httpError(500, { message: 'boom' }));
    const host = await scan();
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
    expect(host.textContent).toContain(translate('sr', 'redeem.failed'));
  });
});
