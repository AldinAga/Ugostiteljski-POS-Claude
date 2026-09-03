'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@/components/ThemeProvider';
import { useState, ReactNode } from 'react';
import { installGlobalCrashHandlers } from '@/lib/crash-reporter';
import { crashReporter } from '@/lib/report-crash';

/**
 * Installed at module scope, not inside a component: `app/error.tsx` and
 * `app/global-error.tsx` are only loaded once an error actually renders, so
 * wiring the global `window.onerror` / `unhandledrejection` handlers there
 * would be too late for exactly the async-rejection crashes they exist to
 * catch. `Providers` is part of the root layout's initial client bundle on
 * every page, so this runs at real app startup instead.
 */
if (typeof window !== 'undefined' && crashReporter.enabled) {
  installGlobalCrashHandlers(crashReporter);
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      })
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>{children}</ThemeProvider>
    </QueryClientProvider>
  );
}
