'use client';

import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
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
    // The device start page runs on tills with no session, possibly with no internet: probing
    // /auth/me there would only hang or 401. Read from window so it is the real address.
    if (window.location.pathname.startsWith('/uredjaj')) return;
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
