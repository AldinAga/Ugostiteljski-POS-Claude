import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

const setPin = vi.fn();
const createEmployee = vi.fn();

const EMPLOYEES = [
  {
    id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    firstName: 'Ana',
    lastName: 'Anić',
    employeeCode: 'EMP002',
    email: 'ana@example.rs',
    phone: null,
    isActive: true,
    locationId: null,
  },
  {
    id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    firstName: 'Beba',
    lastName: 'Bebić',
    employeeCode: 'EMP003',
    email: null,
    phone: null,
    isActive: true,
    locationId: null,
  },
];

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));

vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => false,
  PermissionRequired: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks', () => ({
  useEmployees: () => ({ isLoading: false, isError: false, data: EMPLOYEES }),
  useLocations: () => ({ data: [] }),
  useCreateEmployee: () => ({ mutateAsync: createEmployee, isPending: false }),
  useUpdateEmployee: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeactivateEmployee: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetEmployeePin: () => ({ mutateAsync: setPin, isPending: false }),
  useAssignEmployeeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeEmployeeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useEmployeeRoles: () => ({ data: [], isLoading: false }),
  useRoles: () => ({ data: [], isLoading: false }),
}));

import StaffPage from '../page';

function apiError(message: string, code: string) {
  return Object.assign(new Error(message), { code, status: 409 });
}

async function openPinFor(name: string) {
  const row = screen.getByRole('row', { name: new RegExp(name) });
  fireEvent.click(within(row).getByRole('button', { name: 'Postavi PIN' }));
  return screen.findByLabelText(`Novi PIN za ${name}`);
}

async function submitPin(input: HTMLElement, pin: string) {
  fireEvent.change(input, { target: { value: pin } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj PIN' }));
  });
}

describe('Zaposlenici: Postavi PIN', () => {
  beforeEach(() => {
    setPin.mockReset();
    setPin.mockResolvedValue({ updated: true });
    createEmployee.mockReset();
  });

  it('offers "Postavi PIN" for every existing employee', () => {
    render(<StaffPage />);
    expect(screen.getAllByRole('button', { name: 'Postavi PIN' })).toHaveLength(2);
  });

  it('sets the PIN of the chosen employee and confirms it by name, never by id', async () => {
    const { container } = render(<StaffPage />);
    const input = await openPinFor('Beba Bebić');
    await submitPin(input, '4821');

    expect(setPin).toHaveBeenCalledTimes(1);
    expect(setPin).toHaveBeenCalledWith({ id: EMPLOYEES[1].id, pin: '4821' });
    expect(screen.getByRole('status').textContent).toContain('PIN je postavljen za Beba Bebić.');
    // The confirmation and the row never show the raw id or the PIN that was typed.
    expect(container.textContent).not.toContain(EMPLOYEES[1].id);
    expect(container.textContent).not.toContain('4821');
  });

  it('masks the PIN field and asks for the numeric keypad', async () => {
    render(<StaffPage />);
    const input = (await openPinFor('Ana Anić')) as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.inputMode).toBe('numeric');
    expect(input.autocomplete).toBe('off');
  });

  it.each(['12', '1234567', '12a4'])(
    'refuses %s before sending anything, with the 4 to 6 digits message',
    async (pin) => {
      render(<StaffPage />);
      const input = await openPinFor('Ana Anić');
      await submitPin(input, pin);

      expect(setPin).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain('PIN mora imati 4 do 6 cifara.');
    }
  );

  it('says the PIN is taken when another employee already uses it, and keeps the field open', async () => {
    setPin.mockRejectedValue(
      apiError('Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.', 'PIN_TAKEN')
    );
    render(<StaffPage />);
    const input = await openPinFor('Ana Anić');
    await submitPin(input, '4821');

    expect(screen.getByRole('alert').textContent).toContain(
      'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.'
    );
    expect(screen.queryByText(/PIN je postavljen/)).toBeNull();
    expect(screen.getByLabelText('Novi PIN za Ana Anić')).toBeTruthy();
  });

  it('words PIN_TAKEN itself instead of trusting the server text', async () => {
    setPin.mockRejectedValue(apiError('Conflict', 'PIN_TAKEN'));
    render(<StaffPage />);
    const input = await openPinFor('Ana Anić');
    await submitPin(input, '4821');

    expect(screen.getByRole('alert').textContent).toContain(
      'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.'
    );
  });

  it('shows an honest failure for any other error and never a success', async () => {
    setPin.mockRejectedValue(new Error('HTTP 500'));
    render(<StaffPage />);
    const input = await openPinFor('Ana Anić');
    await submitPin(input, '4821');

    expect(screen.getByRole('alert').textContent).toContain('PIN nije sačuvan');
    expect(screen.queryByText(/PIN je postavljen/)).toBeNull();
  });

  it('shows PIN_TAKEN for a new employee too, instead of the raw server text', async () => {
    createEmployee.mockRejectedValue(apiError('Conflict', 'PIN_TAKEN'));
    render(<StaffPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Novi zaposlenik' }));
    fireEvent.change(screen.getByLabelText('Ime'), { target: { value: 'Cica' } });
    fireEvent.change(screen.getByLabelText('Prezime'), { target: { value: 'Cicić' } });
    fireEvent.change(screen.getByLabelText('Šifra zaposlenika'), { target: { value: 'EMP009' } });
    fireEvent.change(screen.getByLabelText('PIN za POS terminal'), { target: { value: '4821' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Kreiraj zaposlenika' }));
    });

    expect(screen.getByRole('alert').textContent).toContain(
      'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.'
    );
  });
});
