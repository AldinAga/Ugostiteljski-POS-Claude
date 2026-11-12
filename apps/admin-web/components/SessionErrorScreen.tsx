'use client';

import { useState } from 'react';
import { LogOut, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';

interface SessionErrorViewProps {
  message: string;
  busy?: boolean;
  onRetry: () => void;
  onLogout: () => void;
}

/**
 * Pure view — what the tests render. Shown when the page-load /auth/me probe fails
 * with something other than 401 (a 401 already redirects to /login), e.g. a 403 when
 * the tenant's entitlement snapshot withholds a module. The owner gets a way forward
 * (retry, or log out and try another account) instead of a bare status line.
 */
export function SessionErrorView({
  message,
  busy = false,
  onRetry,
  onLogout,
}: SessionErrorViewProps) {
  return (
    <div className="relative flex min-h-screen items-center justify-center px-4">
      <div className="mesh-bg" aria-hidden="true" />
      <section
        role="alert"
        aria-labelledby="session-error-title"
        className="admin-card page-enter relative z-10 w-full max-w-md p-8 text-center"
      >
        <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
          <ShieldAlert className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1
          id="session-error-title"
          className="text-xl font-semibold text-gray-900 dark:text-white"
        >
          Sesiju nije moguće učitati
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-gray-600 dark:text-gray-300">{message}</p>
        <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <button
            type="button"
            onClick={onRetry}
            disabled={busy}
            className="btn-primary press inline-flex min-h-12 items-center justify-center gap-2 px-5"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {busy ? 'Proveravam…' : 'Pokušaj ponovo'}
          </button>
          <button
            type="button"
            onClick={onLogout}
            disabled={busy}
            className="press inline-flex min-h-12 items-center justify-center gap-2 rounded-lg border border-gray-300 px-5 text-sm font-medium text-gray-700 transition-colors disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-gray-100 dark:[@media(hover:hover)_and_(pointer:fine)]:hover:bg-gray-800"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            Odjavi se
          </button>
        </div>
      </section>
    </div>
  );
}

export default function SessionErrorScreen({ message }: { message: string }) {
  const bootstrap = useAuthStore((s) => s.bootstrap);
  const logout = useAuthStore((s) => s.logout);
  const [busy, setBusy] = useState(false);

  const run = (action: () => Promise<void>) => {
    setBusy(true);
    void action().finally(() => setBusy(false));
  };

  return (
    <SessionErrorView
      message={message}
      busy={busy}
      onRetry={() => run(bootstrap)}
      onLogout={() => run(logout)}
    />
  );
}
