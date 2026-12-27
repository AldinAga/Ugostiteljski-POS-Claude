import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { OnboardingProgress, OnboardingStepKey, OnboardingStepStatus } from '@/types';

const LOCATION_ID = '3f2b8c1e-52aa-4c0e-9d3e-0c1f6f0a7b11';
const RESULT_REF = '9a7d1c44-1b2e-4f6a-8d55-2e3c4b5a6f70';

const stepCall = vi.fn();
const skipCall = vi.fn();
let progress: OnboardingProgress | undefined;
let progressError = false;
const refetch = vi.fn();
let locations: { id: string; name: string; isActive: boolean }[] = [];

vi.mock('@/hooks', () => ({
  useOnboardingProgress: () => ({
    data: progress,
    isLoading: false,
    isError: progressError,
    refetch,
  }),
  useLocations: () => ({ data: locations }),
  useOnboardingPrefill: () => ({ data: { name: 'Konoba Test', address: 'Ulica 1' } }),
  useOnboardingStep: (key: string) => ({
    mutateAsync: (body: unknown) => stepCall(key, body),
    isPending: false,
  }),
  useSkipOnboardingStep: () => ({ mutateAsync: skipCall, isPending: false }),
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenantId: 'tenant-1' } }),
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
    progressError = false;
    refetch.mockReset();
    locations = [];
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

  it('after the last step points to staff and licence, which the wizard does not cover', () => {
    progress = progressWith(['location', 'stations', 'owner_pin', 'menu', 'tables', 'connect']);
    render(<PrvoPokretanjePage />);
    const next = screen.getByRole('navigation', { name: 'Šta dalje' });
    expect(
      within(next)
        .getByRole('link', { name: /osoblje/ })
        .getAttribute('href')
    ).toBe('/staff');
    expect(
      within(next)
        .getByRole('link', { name: /licencu/ })
        .getAttribute('href')
    ).toBe('/pretplata');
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

  async function press(name: string | RegExp) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name }));
    });
  }

  it('says the PIN is already set when a 409 leaves the step pending', async () => {
    progress = progressWith(['location', 'stations']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('PIN za kasu je već postavljen.'), { status: 409 })
    );
    render(<PrvoPokretanjePage />);
    fireEvent.change(screen.getByLabelText('PIN'), { target: { value: '1234' } });
    await press('Dalje');
    expect(screen.getByText('PIN je već postavljen. Osvežite stranicu.')).toBeTruthy();
  });

  it('shows Serbian text for a throttled PIN request', async () => {
    progress = progressWith(['location', 'stations']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('ThrottlerException: Too Many Requests'), { status: 429 })
    );
    render(<PrvoPokretanjePage />);
    fireEvent.change(screen.getByLabelText('PIN'), { target: { value: '1234' } });
    await press('Dalje');
    expect(screen.getByText('Previše pokušaja. Sačekajte minut pa pokušajte ponovo.')).toBeTruthy();
    expect(screen.queryByText(/Throttler/)).toBeNull();
  });

  it('offers the sample menu on the summary after setup is complete', async () => {
    progress = progressWith(['location', 'stations', 'owner_pin', 'menu', 'tables', 'connect']);
    stepCall.mockResolvedValueOnce({ copied: true, products: 12, missingStationCodes: [] });
    render(<PrvoPokretanjePage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByText('Primer menija možete učitati i naknadno.')).toBeTruthy();
    await press('Učitaj primer menija');
    expect(stepCall).toHaveBeenCalledWith('menu', { mode: 'sample' });
    expect(screen.getByText('Primer menija je učitan.')).toBeTruthy();
  });

  it('shows the honest 409 when a menu already exists on the summary', async () => {
    progress = progressWith(['location', 'stations', 'owner_pin', 'menu', 'tables', 'connect']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('Meni već postoji, primer nije učitan.'), { status: 409 })
    );
    render(<PrvoPokretanjePage />);
    await press('Učitaj primer menija');
    expect(screen.getByText('Meni već postoji, primer nije učitan.')).toBeTruthy();
  });

  it('shows an alert and a retry when progress cannot be loaded', () => {
    progress = undefined;
    progressError = true;
    render(<PrvoPokretanjePage />);
    expect(screen.getByRole('alert').textContent).toContain('Ne mogu da učitam napredak.');
    fireEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('moves focus to the step heading when the step changes', () => {
    progress = progressWith(['location']);
    const { rerender } = render(<PrvoPokretanjePage />);
    progress = progressWith(['location', 'stations']);
    rerender(<PrvoPokretanjePage />);
    const heading = screen.getByRole('heading', { name: 'Vaš PIN za kasu' });
    expect(document.activeElement).toBe(heading);
  });

  it('marks a skipped step differently from a done one', () => {
    progress = progressWith(['location'], ['stations']);
    render(<PrvoPokretanjePage />);
    const steps = screen.getByRole('list', { name: 'Koraci' });
    expect(within(steps).getByText(/preskočeno/).textContent).toContain('(preskočeno)');
    // Never the done check on a skipped step: only a step with evidence shows done.
    const items = within(steps).getAllByRole('listitem');
    const done = items.find((li) => li.textContent?.includes('Lokal'))!;
    const skipped = items.find((li) => li.textContent?.includes('preskočeno'))!;
    expect(done.querySelector('.lucide-check')).not.toBeNull();
    expect(skipped.querySelector('.lucide-check')).toBeNull();
    expect(skipped.querySelector('[data-step-state="skipped"]')).not.toBeNull();
  });

  it('keeps a rejected step pending instead of showing it done', async () => {
    progress = progressWith(['location', 'stations', 'owner_pin']);
    stepCall.mockRejectedValueOnce(new Error('Greška'));
    render(<PrvoPokretanjePage />);
    await press('Počni sa praznim menijem');
    expect(screen.getByRole('heading', { name: 'Meni' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Greška');
  });

  it.each([
    ['stations', ['location'], 'Dalje'],
    ['menu', ['location', 'stations', 'owner_pin'], 'Počni sa praznim menijem'],
    ['tables', ['location', 'stations', 'owner_pin', 'menu'], 'Dalje'],
  ] as const)('%s step shows Prvo napravite lokal.', async (_key, done, button) => {
    progress = progressWith([...done]);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('Prvo napravite lokal.'), { status: 409 })
    );
    render(<PrvoPokretanjePage />);
    await press(button);
    expect(screen.getByText('Prvo napravite lokal.')).toBeTruthy();
  });

  it.each([
    'Lokal je upravo napravljen drugim putem. Pokušajte ponovo.',
    'Za ovaj nalog nije podešeno pravno lice. Obratite se podršci da ga dodaju.',
  ])('location step renders the server 409: %s', async (message) => {
    stepCall.mockRejectedValueOnce(Object.assign(new Error(message), { status: 409 }));
    render(<PrvoPokretanjePage />);
    await press('Dalje');
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Lokal' })).toBeTruthy();
  });

  it('adopts an existing location by name without showing its id', async () => {
    locations = [
      { id: LOCATION_ID, name: 'Stari lokal', isActive: true },
      { id: RESULT_REF, name: 'Zatvoren', isActive: false },
    ];
    stepCall.mockResolvedValueOnce({ locationId: LOCATION_ID, created: false });
    const { container } = render(<PrvoPokretanjePage />);
    fireEvent.click(screen.getByLabelText('Koristi postojeći lokal'));
    const select = screen.getByLabelText('Postojeći lokal') as HTMLSelectElement;
    expect(within(select).queryByText('Zatvoren')).toBeNull();
    fireEvent.change(select, { target: { value: LOCATION_ID } });
    expect(container.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    await press('Dalje');
    expect(stepCall).toHaveBeenCalledWith('location', { useExistingLocationId: LOCATION_ID });
  });

  it('does not offer to adopt when there is no active location', () => {
    render(<PrvoPokretanjePage />);
    expect(screen.queryByLabelText('Koristi postojeći lokal')).toBeNull();
  });

  it('a refused step is announced and tied to the PIN field, which is 40px high', async () => {
    progress = progressWith(['location', 'stations']);
    stepCall.mockRejectedValueOnce(
      Object.assign(new Error('PIN_TAKEN'), { code: 'PIN_TAKEN', status: 409 })
    );
    render(<PrvoPokretanjePage />);
    const input = screen.getByLabelText('PIN') as HTMLInputElement;
    expect(input.className).toContain('min-h-11');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    fireEvent.change(input, { target: { value: '1234' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dalje' }));
    });
    const alert = screen.getByRole('alert');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(alert.id);
    expect(alert.id).not.toBe('');
  });
});
