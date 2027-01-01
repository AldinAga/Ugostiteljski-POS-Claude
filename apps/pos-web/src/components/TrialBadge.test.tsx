import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));

import { TrialBadge } from './TrialBadge';
import { daysLabel } from '@/utils/daysLabel';
import { useAuthStore, usePairingStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 24 * 60 * 60 * 1000;
let host: HTMLDivElement;
let root: Root;

const badge = () => host.querySelector('[data-testid="trial-badge"]');
const inDays = (n: number) => new Date(Date.now() + n * DAY - 60_000).toISOString();

async function mount() {
  await act(async () => {
    root.render(<TrialBadge />);
  });
}

beforeEach(() => {
  cloud.get.mockReset();
  usePairingStore.setState({ isPaired: true } as never);
  useAuthStore.setState({ isAuthenticated: true } as never);
  useLicenceLockStore.getState().clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('daysLabel', () => {
  it.each([
    [1, '1 dan'],
    [2, '2 dana'],
    [5, '5 dana'],
    [11, '11 dana'],
    [21, '21 dan'],
    [14, '14 dana'],
  ])('%i -> %s', (n, text) => expect(daysLabel(n)).toBe(text));
});

describe('TrialBadge', () => {
  it('says how many days the trial has left, built from the end date', async () => {
    cloud.get.mockResolvedValue({ state: 'VALID', trial: true, currentPeriodEnd: inDays(9) });
    await mount();
    expect(cloud.get).toHaveBeenCalledWith('/licence/status');
    expect(badge()?.textContent).toBe('Probna verzija, ističe za 9 dana.');
  });

  it('the last day still reads 1 dan, never 0', async () => {
    cloud.get.mockResolvedValue({ trial: true, currentPeriodEnd: inDays(0.5) });
    await mount();
    expect(badge()?.textContent).toBe('Probna verzija, ističe za 1 dan.');
  });

  it('shows nothing on a paid licence', async () => {
    cloud.get.mockResolvedValue({ state: 'VALID', trial: false, currentPeriodEnd: inDays(9) });
    await mount();
    expect(badge()).toBeNull();
  });

  it.each([
    ['no date', { trial: true }],
    ['a date that is not one', { trial: true, currentPeriodEnd: 'nope' }],
    ['a date already past', { trial: true, currentPeriodEnd: inDays(-2) }],
    ['trial as a string', { trial: 'true', currentPeriodEnd: inDays(5) }],
  ])('shows nothing for %s: unknown is not a claim', async (_n, body) => {
    cloud.get.mockResolvedValue(body);
    await mount();
    expect(badge()).toBeNull();
  });

  it('shows nothing when the cloud cannot be asked', async () => {
    cloud.get.mockRejectedValue(new Error('offline'));
    await mount();
    expect(badge()).toBeNull();
  });

  it('asks nothing before the till is paired and a cashier is signed in', async () => {
    usePairingStore.setState({ isPaired: false } as never);
    await mount();
    expect(cloud.get).not.toHaveBeenCalled();
    expect(badge()).toBeNull();
  });

  it('forgets the number when the cashier signs out', async () => {
    cloud.get.mockResolvedValue({ trial: true, currentPeriodEnd: inDays(9) });
    await mount();
    expect(badge()).not.toBeNull();
    await act(async () => {
      useAuthStore.setState({ isAuthenticated: false } as never);
    });
    expect(badge()).toBeNull();
  });

  it('a lock in progress outranks it', async () => {
    cloud.get.mockResolvedValue({ trial: true, currentPeriodEnd: inDays(9) });
    await mount();
    expect(badge()).not.toBeNull();
    await act(async () => {
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: { status: 402, data: { code: 'subscription_expired' } },
      });
    });
    expect(badge()).toBeNull();
  });
});
