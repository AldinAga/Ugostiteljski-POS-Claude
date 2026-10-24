import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { OnboardingProgress, OnboardingStepKey, OnboardingStepStatus } from '@/types';

const LOCATION_ID = '3f2b8c1e-52aa-4c0e-9d3e-0c1f6f0a7b11';
const RESULT_REF = '9a7d1c44-1b2e-4f6a-8d55-2e3c4b5a6f70';

const stepCall = vi.fn();
const skipCall = vi.fn();
let progress: OnboardingProgress | undefined;

vi.mock('@/hooks', () => ({
  useOnboardingProgress: () => ({ data: progress, isLoading: false }),
  useOnboardingPrefill: () => ({ data: { name: 'Konoba Test', address: 'Ulica 1' } }),
  useOnboardingStep: (key: string) => ({
    mutateAsync: (body: unknown) => stepCall(key, body),
    isPending: false,
  }),
  useSkipOnboardingStep: () => ({ mutateAsync: skipCall, isPending: false }),
}));

vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import PrvoPokretanjePage from '../page';

const ORDER: OnboardingStepKey[] = [
  'location',
  'stations',
  'owner_pin',
  'menu',
  'tables',
  'connect',
];

function progressWith(
  done: OnboardingStepKey[],
  skipped: OnboardingStepKey[] = []
): OnboardingProgress {
  const statusOf = (key: OnboardingStepKey): OnboardingStepStatus =>
    done.includes(key) ? 'done' : skipped.includes(key) ? 'skipped' : 'pending';
  return {
    steps: ORDER.map((key) => ({
      key,
      status: statusOf(key),
      completedAt: statusOf(key) === 'pending' ? null : '2026-10-20T10:00:00Z',
    })),
    locationId: done.includes('location') ? LOCATION_ID : null,
    complete: ORDER.every((k) => statusOf(k) !== 'pending'),
    // A stored result_ref must never be shown outside "Tehnički detalji".
    ...({ resultRef: RESULT_REF } as object),
  };
}

describe('Prvo pokretanje wizard', () => {
  beforeEach(() => {
    stepCall.mockReset();
    skipCall.mockReset();
    progress = progressWith([]);
  });

  it('resumes at first pending step after reload', () => {
    progress = progressWith(['location', 'stations']);
    render(<PrvoPokretanjePage />);
    expect(screen.getByRole('heading', { name: 'Vaš PIN za kasu' })).toBeTruthy();
    expect(screen.getByText('Na kasi se prijavljujete samo ovim PIN-om.')).toBeTruthy();
  });

  it('starts at Lokal with the legal entity prefilled and no way to skip', () => {
    render(<PrvoPokretanjePage />);
    expect(screen.getByRole('heading', { name: 'Lokal' })).toBeTruthy();
    expect((screen.getByLabelText('Naziv lokala') as HTMLInputElement).value).toBe('Konoba Test');
    expect(screen.queryByRole('button', { name: 'Preskoči' })).toBeNull();
  });

  it('Učitaj primer menija sends one request when pressed twice', async () => {
    progress = progressWith(['location', 'stations', 'owner_pin']);
    stepCall.mockReturnValue(new Promise(() => {}));
    render(<PrvoPokretanjePage />);
    const button = screen.getByRole('button', { name: 'Učitaj primer menija' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(stepCall).toHaveBeenCalledTimes(1);
    expect(stepCall).toHaveBeenCalledWith('menu', { mode: 'sample' });
    const after = screen.getByRole('button', { name: 'Učitaj primer menija' });
    expect((after as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows PIN_TAKEN message and lets the owner retry', async () => {
    progress = progressWith(['location', 'stations']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('PIN_TAKEN'), { code: 'PIN_TAKEN', status: 409 })
    );
    stepCall.mockResolvedValueOnce({ updated: true });
    render(<PrvoPokretanjePage />);
    const input = screen.getByLabelText('PIN') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '1234' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dalje' }));
    });
    expect(screen.getByText('Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '5678' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dalje' }));
    });
    expect(stepCall).toHaveBeenLastCalledWith('owner_pin', { pin: '5678' });
    expect(screen.queryByText(/Ovaj PIN već koristi/)).toBeNull();
  });

  it('treats a 409 on a settled PIN step as already set, not as an error', async () => {
    progress = progressWith(['location', 'stations']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('Korak je već obrađen.'), { status: 409 })
    );
    render(<PrvoPokretanjePage />);
    fireEvent.change(screen.getByLabelText('PIN'), { target: { value: '1234' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dalje' }));
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks how many tables and sends the count', async () => {
    progress = progressWith(['location', 'stations', 'owner_pin', 'menu']);
    stepCall.mockResolvedValue({ areaId: 'x', created: 12, kept: 0 });
    render(<PrvoPokretanjePage />);
    fireEvent.change(screen.getByLabelText('Koliko stolova imate?'), { target: { value: '12' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dalje' }));
    });
    expect(stepCall).toHaveBeenCalledWith('tables', { count: 12 });
  });

  it('links Povezivanje to /locations/connect', () => {
    progress = progressWith(['location', 'stations', 'owner_pin', 'menu', 'tables']);
    render(<PrvoPokretanjePage />);
    const link = screen.getByRole('link', { name: /Povežite restoran/ });
    expect(link.getAttribute('href')).toBe('/locations/connect');
  });

  it('no UUID is rendered outside the collapsed Tehnički detalji', () => {
    progress = progressWith(['location', 'stations']);
    const { container } = render(<PrvoPokretanjePage />);
    const details = container.querySelector('details') as HTMLElement;
    expect(within(details).getByText('Tehnički detalji')).toBeTruthy();
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.textContent).toContain(LOCATION_ID);
    const outside = container.cloneNode(true) as HTMLElement;
    outside.querySelectorAll('details').forEach((d) => d.remove());
    expect(outside.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(outside.textContent).not.toContain(RESULT_REF);
  });
});
