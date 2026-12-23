import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));

import { LicenceGraceNotice } from './LicenceGraceNotice';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const notice = () => host.querySelector('[data-testid="licence-grace-notice"]');

async function mount() {
  await act(async () => {
    root.render(<LicenceGraceNotice />);
  });
}

const refused423 = {
  isAxiosError: true,
  response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
};

beforeEach(() => {
  cloud.get.mockReset();
  useLicenceLockStore.getState().clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useLicenceLockStore.getState().clear();
});

describe('LicenceGraceNotice', () => {
  it('warns with the date while the cloud says GRACE and nothing is locked', async () => {
    cloud.get.mockResolvedValue({ state: 'GRACE', graceUntil: '2099-01-05T10:00:00.000Z' });
    await mount();

    expect(cloud.get).toHaveBeenCalledWith('/licence/status');
    expect(notice()?.textContent).toContain('kasa radi do 5. 1. 2099.');
  });

  it('says nothing for a valid licence', async () => {
    cloud.get.mockResolvedValue({ state: 'VALID', graceUntil: null });
    await mount();

    expect(notice()).toBeNull();
  });

  it('shows nothing when a lock is already active, even if the cloud says GRACE', async () => {
    useLicenceLockStore.getState().report(refused423);
    cloud.get.mockResolvedValue({ state: 'GRACE', graceUntil: '2099-01-05T10:00:00.000Z' });
    await mount();

    expect(notice()).toBeNull();
  });

  it('hides itself when the lock arrives after the GRACE warning was shown', async () => {
    cloud.get.mockResolvedValue({ state: 'GRACE', graceUntil: '2099-01-05T10:00:00.000Z' });
    await mount();
    expect(notice()).not.toBeNull();

    await act(async () => {
      useLicenceLockStore.getState().report(refused423);
    });
    expect(notice()).toBeNull();
  });
});
