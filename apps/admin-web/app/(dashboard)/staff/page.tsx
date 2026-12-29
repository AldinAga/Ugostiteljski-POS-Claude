'use client';

import { FormEvent, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useAssignEmployeeRole,
  useCreateEmployee,
  useDeactivateEmployee,
  useEmployeeRoles,
  useEmployees,
  useLocations,
  useRevokeEmployeeRole,
  useRoles,
  useSetEmployeePin,
  useUpdateEmployee,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { PermissionRequired, usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import type { Employee } from '@/types';

function fullName(employee: Employee) {
  return `${employee.firstName ?? ''} ${employee.lastName ?? ''}`.trim() || '—';
}

const PIN_FORMAT = /^[0-9]{4,6}$/;
const PIN_FORMAT_MESSAGE = 'PIN mora imati 4 do 6 cifara.';
const PIN_TAKEN_MESSAGE = 'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.';

/**
 * The server answers PIN_FORMAT / PIN_TAKEN with a machine-readable `code`; the wording is chosen
 * here so it stays right even if the server text changes. Anything else is shown as a failure to
 * save, never as a success.
 */
function pinErrorMessage(err: unknown, fallback: string): string {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'PIN_TAKEN') return PIN_TAKEN_MESSAGE;
  if (code === 'PIN_FORMAT') return PIN_FORMAT_MESSAGE;
  return err instanceof Error && err.message ? `${fallback} ${err.message}` : fallback;
}

/**
 * `GET/POST/PUT/DELETE /employees` are all behind
 * `@RequirePermission('tenancy.users.manage')`, so the whole page is gated on
 * that single key. Role assignment additionally reads `GET /roles`, which is
 * behind `tenancy.roles.manage` — a separate key, gated separately below.
 */
export default function StaffPage() {
  return (
    <PermissionRequired permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
      <StaffView />
    </PermissionRequired>
  );
}

function StaffView() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManageRoles = usePermission(PERMISSIONS.TENANCY_ROLES_MANAGE);

  const [activeOnly, setActiveOnly] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [rolesFor, setRolesFor] = useState<Employee | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pinFor, setPinFor] = useState<Employee | null>(null);
  const [pinValue, setPinValue] = useState('');
  const [pinNotice, setPinNotice] = useState<string | null>(null);

  const employeesQuery = useEmployees({ activeOnly });
  const setEmployeePin = useSetEmployeePin();
  const locationsQuery = useLocations(tenantId, undefined, { enabled: Boolean(tenantId) });
  const createEmployee = useCreateEmployee();
  const updateEmployee = useUpdateEmployee();
  const deactivateEmployee = useDeactivateEmployee();

  const employees = employeesQuery.data ?? [];
  const locations = locationsQuery.data ?? [];
  const saving = createEmployee.isPending || updateEmployee.isPending;

  function openCreate() {
    setEditing(null);
    setError(null);
    setShowForm(true);
  }

  function openEdit(employee: Employee) {
    setEditing(employee);
    setError(null);
    setShowForm(true);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const firstName = String(form.get('firstName') ?? '').trim();
    const lastName = String(form.get('lastName') ?? '').trim();
    const employeeCode = String(form.get('employeeCode') ?? '').trim();
    const pin = String(form.get('pin') ?? '').trim();
    const email = String(form.get('email') ?? '').trim();
    const phone = String(form.get('phone') ?? '').trim();
    const locationId = String(form.get('locationId') ?? '');

    if (!firstName || !lastName) {
      setError('Ime i prezime su obavezni.');
      return;
    }

    try {
      if (editing) {
        // UpdateEmployeeDto has no employeeCode/pin fields — those are
        // create-only server-side.
        await updateEmployee.mutateAsync({
          id: editing.id,
          data: {
            firstName,
            lastName,
            email: email || undefined,
            phone: phone || undefined,
            locationId: locationId || undefined,
          },
        });
      } else {
        if (!employeeCode || !pin) {
          setError('Šifra radnika i PIN su obavezni za novog radnika.');
          return;
        }
        await createEmployee.mutateAsync({
          tenantId,
          firstName,
          lastName,
          employeeCode,
          pin,
          email: email || undefined,
          phone: phone || undefined,
          locationId: locationId || undefined,
        });
      }
      setShowForm(false);
      setEditing(null);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setError(
        code === 'PIN_TAKEN' || code === 'PIN_FORMAT'
          ? pinErrorMessage(err, '')
          : err instanceof Error
            ? err.message
            : 'Čuvanje radnika nije uspelo.'
      );
    }
  }

  function openPin(employee: Employee) {
    setPinFor(pinFor?.id === employee.id ? null : employee);
    setPinValue('');
    setPinNotice(null);
    setError(null);
  }

  async function onSubmitPin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pinFor) return;
    setError(null);
    setPinNotice(null);
    const pin = pinValue.trim();
    if (!PIN_FORMAT.test(pin)) {
      setError(PIN_FORMAT_MESSAGE);
      return;
    }
    try {
      await setEmployeePin.mutateAsync({ id: pinFor.id, pin });
      // Only after the server confirmed; the typed PIN is dropped from the screen at once.
      setPinNotice(`PIN je postavljen za ${fullName(pinFor)}.`);
      setPinFor(null);
      setPinValue('');
    } catch (err) {
      setError(pinErrorMessage(err, 'PIN nije sačuvan.'));
    }
  }

  async function onToggleActive(employee: Employee) {
    setError(null);
    try {
      if (employee.isActive) {
        if (!confirm(`Deaktivirati radnika ${fullName(employee)}?`)) return;
        // DELETE /employees/:id is a soft deactivate (isActive = false).
        await deactivateEmployee.mutateAsync(employee.id);
      } else {
        await updateEmployee.mutateAsync({ id: employee.id, data: { isActive: true } });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Promena statusa nije uspela.');
    }
  }

  return (
    <div>
      <PageHeader
        title="Zaposleni"
        actions={
          <WriteLock active={!showForm}>
            <button
              type="button"
              onClick={() => (showForm ? setShowForm(false) : openCreate())}
              className="btn-primary"
            >
              {showForm ? 'Zatvori' : 'Novi radnik'}
            </button>
          </WriteLock>
        }
      />

      <WriteLockNotice />

      <div className="mb-4">
        <label className="flex min-h-11 items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
          />
          Prikaži samo aktivne
        </label>
      </div>

      {error && (
        <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {pinNotice && (
        <p role="status" className="mb-4 text-sm text-green-700 dark:text-green-400">
          {pinNotice}
        </p>
      )}

      {pinFor && (
        <>
          <form
            onSubmit={onSubmitPin}
            className="mb-6 flex flex-wrap items-end gap-3 admin-card p-6"
            aria-label={`Postavi PIN: ${fullName(pinFor)}`}
          >
            <WriteLock>
              <div className="flex flex-col">
                <label htmlFor="newPin" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                  {`Novi PIN za ${fullName(pinFor)}`}
                </label>
                <input
                  id="newPin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  value={pinValue}
                  onChange={(e) => setPinValue(e.target.value)}
                  className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                />
                <span className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  4 do 6 cifara. Svaki zaposleni mora imati drugačiji PIN.
                </span>
              </div>
              <button type="submit" disabled={setEmployeePin.isPending} className="btn-primary">
                {setEmployeePin.isPending ? 'Čuvanje…' : 'Sačuvaj PIN'}
              </button>
            </WriteLock>
            {/* Leaving the form must work even when the licence lapses while it is open. */}
            <button
              type="button"
              className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
              onClick={() => openPin(pinFor)}
            >
              Otkaži
            </button>
          </form>
        </>
      )}

      {showForm && (
        <WriteLock>
          <form
            onSubmit={onSubmit}
            className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-2"
            aria-label={editing ? 'Uredi radnika' : 'Novi radnik'}
          >
            <div className="flex flex-col">
              <label htmlFor="firstName" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Ime
              </label>
              <input
                id="firstName"
                name="firstName"
                defaultValue={editing?.firstName ?? ''}
                required
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="lastName" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Prezime
              </label>
              <input
                id="lastName"
                name="lastName"
                defaultValue={editing?.lastName ?? ''}
                required
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="email" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={editing?.email ?? ''}
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="phone" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Telefon
              </label>
              <input
                id="phone"
                name="phone"
                defaultValue={editing?.phone ?? ''}
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="locationId" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Lokacija
              </label>
              <select
                id="locationId"
                name="locationId"
                defaultValue={editing?.locationId ?? ''}
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              >
                <option value="">Bez lokacije</option>
                {locations.map((location) => (
                  <option key={location.id} value={location.id}>
                    {location.name}
                  </option>
                ))}
              </select>
            </div>

            {!editing && (
              <>
                <div className="flex flex-col">
                  <label
                    htmlFor="employeeCode"
                    className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                  >
                    Šifra radnika
                  </label>
                  <input
                    id="employeeCode"
                    name="employeeCode"
                    required
                    className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                  />
                </div>
                <div className="flex flex-col">
                  <label htmlFor="pin" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                    PIN za POS terminal
                  </label>
                  <input
                    id="pin"
                    name="pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    required
                    className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                  />
                </div>
              </>
            )}

            <div className="md:col-span-2">
              <button type="submit" disabled={saving} className="btn-primary">
                {saving ? 'Čuvanje…' : editing ? 'Sačuvaj izmene' : 'Kreiraj radnika'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {employeesQuery.isLoading ? (
          <p role="status" className="p-6 text-center text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : employeesQuery.isError ? (
          <QueryErrorNotice error={employeesQuery.error}>
            <p role="alert" className="p-6 text-center text-red-600 dark:text-red-400">
              Nije moguće učitati radnike
              {employeesQuery.error instanceof Error ? `: ${employeesQuery.error.message}` : '.'}
            </p>
          </QueryErrorNotice>
        ) : employees.length === 0 ? (
          <p role="status" className="p-6 text-center text-gray-500 dark:text-gray-400">
            Nema radnika. Dodajte prvog radnika.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Spisak radnika</caption>
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Ime i prezime
                </th>
                <th scope="col" className="px-4 py-3">
                  Šifra
                </th>
                <th scope="col" className="px-4 py-3">
                  Email
                </th>
                <th scope="col" className="px-4 py-3">
                  Telefon
                </th>
                <th scope="col" className="px-4 py-3">
                  Status
                </th>
                <th scope="col" className="px-4 py-3 text-right">
                  Akcije
                </th>
              </tr>
            </thead>
            <tbody>
              {employees.map((employee) => (
                <tr key={employee.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {fullName(employee)}
                  </td>
                  <td className="px-4 py-3">{employee.employeeCode ?? '—'}</td>
                  <td className="px-4 py-3">{employee.email ?? '—'}</td>
                  <td className="px-4 py-3">{employee.phone ?? '—'}</td>
                  <td className="px-4 py-3">{employee.isActive ? 'Aktivan' : 'Neaktivan'}</td>
                  <td className="px-4 py-3">
                    <WriteLock>
                      <div className="flex justify-end gap-3">
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
                          onClick={() => openEdit(employee)}
                        >
                          Uredi
                        </button>
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
                          onClick={() => openPin(employee)}
                        >
                          Postavi PIN
                        </button>
                        {canManageRoles && (
                          <button
                            type="button"
                            className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
                            onClick={() =>
                              setRolesFor(rolesFor?.id === employee.id ? null : employee)
                            }
                            aria-expanded={rolesFor?.id === employee.id}
                          >
                            Uloge
                          </button>
                        )}
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-red-600 dark:text-red-400"
                          onClick={() => onToggleActive(employee)}
                        >
                          {employee.isActive ? 'Deaktiviraj' : 'Aktiviraj'}
                        </button>
                      </div>
                    </WriteLock>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {canManageRoles && rolesFor && (
        <EmployeeRolesPanel employee={rolesFor} onClose={() => setRolesFor(null)} />
      )}
    </div>
  );
}

/**
 * Role assignment for a single employee. Both `GET /roles` and
 * `POST|DELETE /employees/:id/roles` are permission-gated server-side
 * (`tenancy.roles.manage` / `tenancy.users.manage`); this panel is only
 * rendered when the caller holds the roles key.
 */
function EmployeeRolesPanel({ employee, onClose }: { employee: Employee; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const rolesQuery = useRoles();
  const assignedQuery = useEmployeeRoles(employee.id);
  const assignRole = useAssignEmployeeRole();
  const revokeRole = useRevokeEmployeeRole();

  const allRoles = rolesQuery.data ?? [];
  const assigned = assignedQuery.data ?? [];
  const assignedIds = new Set(assigned.map((role) => role.roleId));

  async function onToggle(roleId: string, isAssigned: boolean) {
    setError(null);
    try {
      if (isAssigned) {
        await revokeRole.mutateAsync({ employeeId: employee.id, roleId });
      } else {
        await assignRole.mutateAsync({ employeeId: employee.id, roleId });
      }
      await assignedQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Promena uloge nije uspela.');
    }
  }

  return (
    <section className="mt-6 admin-card p-6" aria-label={`Uloge — ${fullName(employee)}`}>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="font-semibold text-gray-900 dark:text-white">
          Uloge — {fullName(employee)}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-11 items-center rounded px-2 text-sm text-gray-600 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:text-gray-300 dark:focus-visible:ring-primary-500"
          aria-label="Zatvori uloge"
        >
          Zatvori
        </button>
      </div>

      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {rolesQuery.isLoading || assignedQuery.isLoading ? (
        <p role="status" className="py-4 text-center text-gray-500 dark:text-gray-400">
          Učitavanje…
        </p>
      ) : rolesQuery.isError || assignedQuery.isError ? (
        <QueryErrorNotice error={rolesQuery.error ?? assignedQuery.error}>
          <p role="alert" className="py-4 text-center text-red-600 dark:text-red-400">
            Nije moguće učitati uloge.
          </p>
        </QueryErrorNotice>
      ) : allRoles.length === 0 ? (
        <p role="status" className="py-4 text-center text-gray-500 dark:text-gray-400">
          Nema definiranih uloga.
        </p>
      ) : (
        <ul className="space-y-2" role="list">
          {allRoles.map((role) => {
            const isAssigned = assignedIds.has(role.id);
            return (
              <li key={role.id} className="flex items-center justify-between gap-4">
                <span className="text-sm text-gray-700 dark:text-gray-200">
                  {role.name}
                  {role.isSystem && (
                    <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">
                      (sistemska)
                    </span>
                  )}
                </span>
                <WriteLock>
                  <button
                    type="button"
                    onClick={() => onToggle(role.id, isAssigned)}
                    className={`min-h-11 rounded border px-3 py-1.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 ${
                      isAssigned
                        ? 'border-red-300 text-red-600 dark:border-red-700 dark:text-red-400'
                        : 'border-gray-300 text-primary-600 dark:border-gray-600'
                    }`}
                  >
                    {isAssigned ? 'Ukloni' : 'Dodeli'}
                  </button>
                </WriteLock>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
