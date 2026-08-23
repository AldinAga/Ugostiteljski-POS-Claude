'use client';

import type { ReactNode } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import { hasAnyPermission, hasPermission } from '@/lib/permissions';

/**
 * Reads the caller's effective permissions (from GET /auth/me, stored by
 * auth-store). Deny-by-default: an unknown or empty permission list grants
 * nothing.
 */
export function usePermission(required: string): boolean {
  return useAuthStore((state) => hasPermission(state.user?.permissions, required));
}

/** True when the caller holds at least one of `required`. */
export function useAnyPermission(required: readonly string[]): boolean {
  return useAuthStore((state) => hasAnyPermission(state.user?.permissions, required));
}

/**
 * Renders `children` only when the caller holds `permission` (or, with
 * `anyOf`, at least one of the listed keys). Purely a usability layer — the
 * server re-checks the same key on every request.
 */
export default function PermissionGate({
  permission,
  anyOf,
  fallback = null,
  children,
}: {
  permission?: string;
  anyOf?: readonly string[];
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const keys = anyOf ?? (permission ? [permission] : []);
  const allowed = useAnyPermission(keys);
  return <>{allowed ? children : fallback}</>;
}

/**
 * Full-page guard for routes whose primary data source is permission-gated
 * server-side. Shows an explicit "no access" message instead of an empty
 * table plus a 403 toast.
 */
export function PermissionRequired({
  permission,
  children,
}: {
  permission: string;
  children: ReactNode;
}) {
  const allowed = usePermission(permission);
  const permissionsLoaded = useAuthStore((state) => state.permissionsLoaded);
  const permissionsError = useAuthStore((state) => state.permissionsError);

  if (allowed) return <>{children}</>;

  if (!permissionsLoaded) {
    return (
      <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
        Provjera ovlaštenja…
      </p>
    );
  }

  return (
    <div role="alert" className="rounded-lg bg-white p-6 shadow dark:bg-gray-800">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Nemate pristup</h2>
      <p className="text-sm text-gray-500 dark:text-gray-400">
        Za ovu stranicu potrebno je ovlaštenje <code>{permission}</code>. Obratite se
        administratoru.
      </p>
      {permissionsError && (
        <p className="mt-2 text-sm text-red-600">
          Ovlaštenja nije bilo moguće učitati: {permissionsError}
        </p>
      )}
    </div>
  );
}
