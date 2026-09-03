'use client';

import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth-store';
import { installGlobalCrashHandlers } from '@/lib/crash-reporter';
import { crashReporter } from '@/lib/report-crash';

/**
 * Installed at module scope, not inside a component: `app/error.tsx` and
 * `app/global-error.tsx` are only loaded once an error actually renders, so
 * wiring the global `window.onerror` / `unhandledrejection` handlers there
 * would be too late for exactly the async-rejection crashes they exist to
 * catch. `providers.tsx` is part of the root layout's initial client bundle
 * on every page, so this runs at real app startup instead.
 */
if (typeof window !== 'undefined' && crashReporter.enabled) {
  installGlobalCrashHandlers(crashReporter);
}

/**
 * Re-fetches the caller's employee record + effective permissions from
 * GET /auth/me once per page load. The persisted zustand session restores the
 * token (and a cached permission list, used only to avoid a nav flicker), but
 * permissions are never trusted across reloads without re-asking the server —
 * a role change must take effect on the next load, not on the next login.
 */
function AuthBootstrap() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const permissionsLoaded = useAuthStore((s) => s.permissionsLoaded);
  const fetchMe = useAuthStore((s) => s.fetchMe);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (isAuthenticated && !permissionsLoaded) {
      void fetchMe();
    }
  }, [isAuthenticated, permissionsLoaded, fetchMe]);

  useEffect(() => {
    // Several endpoints (e.g. GET /employees, GET /roles) are tenant-scoped
    // from the JWT rather than a query param, so their cache keys carry no
    // tenant. Drop the whole cache on sign-out so a second sign-in in the same
    // tab can never read the previous session's rows.
    if (!isAuthenticated) {
      queryClient.clear();
    }
  }, [isAuthenticated, queryClient]);

  return null;
}

export default function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      })
  );

  return (
    <QueryClientProvider client={queryClient}>
      <AuthBootstrap />
      {children}
    </QueryClientProvider>
  );
}
