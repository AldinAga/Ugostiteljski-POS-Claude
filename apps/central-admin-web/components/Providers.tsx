'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { ThemeProvider } from '@/components/ThemeProvider';
import { useAuthStore } from '@/stores/auth-store';
import { setUnauthorizedHandler } from '@/utils/sessionAuth';
import { installGlobalCrashHandlers } from '@/lib/crash-reporter';
import { crashReporter } from '@/lib/report-crash';

if (typeof window !== 'undefined' && crashReporter.enabled) {
  installGlobalCrashHandlers(crashReporter);
}

/** Installs the sole 401 teardown/redirect owner and probes the cookie session. */
function AuthBootstrap() {
  const router = useRouter();
  const bootstrap = useAuthStore((state) => state.bootstrap);
  const queryClient = useQueryClient();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      useAuthStore.getState().clearSession();
      queryClient.clear();
      if (window.location.pathname !== '/login') router.replace('/login');
    });
    void bootstrap();
    return () => setUnauthorizedHandler(null);
  }, [bootstrap, queryClient, router]);

  return null;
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
      <AuthBootstrap />
      <ThemeProvider>{children}</ThemeProvider>
    </QueryClientProvider>
  );
}
