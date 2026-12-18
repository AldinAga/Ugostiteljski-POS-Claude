import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mutateAsync = vi.fn();
const thresholdQuery = vi.fn();
const canEdit = vi.fn();
vi.mock('@/hooks', () => ({
  useLocations: () => ({ data: [{ id: 'l1', name: 'Centar' }], isLoading: false }),
}));
vi.mock('@/hooks/useStornoThreshold', () => ({
  useStornoThreshold: () => thresholdQuery(),
  useSaveStornoThreshold: () => ({ mutateAsync, isPending: false }),
}));
vi.mock('@/components/PermissionGate', () => ({ useAnyPermission: () => canEdit() }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't1' } }),
}));

import { StornoThresholdSection } from '../settings/StornoThresholdSection';

const row = {
  locationId: 'l1',
  thresholdMinor: 150000,
  version: 2,
  appliedVersion: null,
  appliedThresholdMinor: null,
  appliedAt: null,
  updatedAt: null,
  updatedBy: null,
};
const show = (data: unknown) =>
  thresholdQuery.mockReturnValue({ data, isLoading: false, isError: false });

beforeEach(() => {
  vi.clearAllMocks();
  canEdit.mockReturnValue(true);
});

describe('StornoThresholdSection', () => {
  it('shows default state for version 0', async () => {
    show({ ...row, thresholdMinor: 0, version: 0 });
    render(<StornoThresholdSection />);
    expect(await screen.findByText(/Nije podešeno: svaki storno traži šefa/)).toBeTruthy();
    expect(screen.queryByText(/Primenjeno na kasi/)).toBeNull();
  });

  it('shows pending vs applied', async () => {
    show(row);
    const { unmount } = render(<StornoThresholdSection />);
    expect(await screen.findByText(/Čeka kasu/)).toBeTruthy();
    expect(screen.getByText('1.500,00 din.')).toBeTruthy();
    unmount();
    show({ ...row, appliedVersion: 2, appliedThresholdMinor: 150000 });
    render(<StornoThresholdSection />);
    expect(await screen.findByText('Primenjeno na kasi.')).toBeTruthy();
    expect(screen.getByText('Na kasi trenutno: 1.500,00 din.')).toBeTruthy();
  });

  describe('Na kasi trenutno', () => {
    it('pending: shows the old value the till still enforces next to the requested one', async () => {
      show({ ...row, version: 3, appliedVersion: 2, appliedThresholdMinor: 100000 });
      render(<StornoThresholdSection />);
      expect(await screen.findByText(/Čeka kasu/)).toBeTruthy();
      expect(screen.getByText('1.500,00 din.')).toBeTruthy();
      expect(screen.getByText('Na kasi trenutno: 1.000,00 din.')).toBeTruthy();
    });

    it('null value with an applied version is unknown', async () => {
      show({ ...row, appliedVersion: 1, appliedThresholdMinor: null });
      render(<StornoThresholdSection />);
      expect(await screen.findByText('Na kasi trenutno: nepoznato')).toBeTruthy();
    });

    it('0 din. is a real value, not unknown', async () => {
      show({ ...row, appliedVersion: 1, appliedThresholdMinor: 0 });
      render(<StornoThresholdSection />);
      expect(await screen.findByText('Na kasi trenutno: 0,00 din.')).toBeTruthy();
      expect(screen.queryByText(/nepoznato/)).toBeNull();
    });

    it('till never pulled: not set', async () => {
      show(row);
      render(<StornoThresholdSection />);
      expect(await screen.findByText('Na kasi trenutno: nije podešeno')).toBeTruthy();
    });

    it('no row (default): no till line', async () => {
      show({ ...row, thresholdMinor: 0, version: 0 });
      render(<StornoThresholdSection />);
      await screen.findByText(/Nije podešeno: svaki storno/);
      expect(screen.queryByText(/Na kasi trenutno/)).toBeNull();
    });
  });

  it('sends minor units and shows invalid input as alert without calling the API', async () => {
    show(row);
    mutateAsync.mockResolvedValue(row);
    render(<StornoThresholdSection />);
    const input = await screen.findByLabelText(/Prag u dinarima/);
    fireEvent.change(input, { target: { value: '2.000,50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj prag' }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ locationId: 'l1', thresholdMinor: 200050 })
    );
    mutateAsync.mockClear();
    fireEvent.change(input, { target: { value: '-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj prag' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/negativan/);
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it.each([
    [403, "Module 'fiscalization' is disabled", /Modul „fiskalizacija“/],
    [404, 'Not Found', /Lokacija nije pronađena/],
    [400, 'thresholdMinor must be an integer', /Unesite iznos od 0 do/],
  ])('shows server error %i in Serbian', async (status, message, expected) => {
    show(row);
    mutateAsync.mockRejectedValue(Object.assign(new Error(message), { status }));
    render(<StornoThresholdSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sačuvaj prag' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(expected);
  });

  it('follows the admin a11y rules: min-h-10 controls, no dim or gray-400 text', async () => {
    show(row);
    const { container } = render(<StornoThresholdSection />);
    await screen.findByLabelText(/Prag u dinarima/);
    const controls = container.querySelectorAll('button, input, select');
    expect(controls.length).toBeGreaterThan(1);
    controls.forEach((el) => expect(el.className).toContain('min-h-10'));
    expect(container.innerHTML).not.toMatch(/text-gray-400|opacity-(60|70)/);
  });

  it('is read-only without permission', async () => {
    canEdit.mockReturnValue(false);
    show(row);
    render(<StornoThresholdSection />);
    const input = (await screen.findByLabelText(/Prag u dinarima/)) as HTMLInputElement;
    expect(input.readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Sačuvaj prag' })).toBeNull();
  });
});
