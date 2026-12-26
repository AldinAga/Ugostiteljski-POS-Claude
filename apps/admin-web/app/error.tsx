'use client';

import { useEffect } from 'react';
import { reportCrash } from '@/lib/report-crash';
import BackToTop from '@/components/BackToTop';

/**
 * Route-segment error boundary (App Router convention). Catches throws in the
 * page tree below the root layout; a throw in the root layout itself is caught
 * by `app/global-error.tsx` instead.
 */
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[AdminWeb] Error boundary caught:', error);
    reportCrash(error);
  }, [error]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
      <div className="max-w-md w-full bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8 text-center">
        <h1 className="text-2xl font-bold text-red-600 dark:text-red-400 mb-4">Greška</h1>
        <p className="text-gray-600 dark:text-gray-300 mb-6">
          Došlo je do neočekivane greške. Molimo pokušajte ponovo.
        </p>
        {error.digest && <p className="text-sm text-gray-400 mb-4">Error ID: {error.digest}</p>}
        <button
          onClick={reset}
          className="px-4 py-2 bg-primary-500 text-on-primary press rounded-md hover:bg-primary-hover transition-colors"
        >
          Pokušaj ponovo
        </button>
      </div>
      <BackToTop />
    </div>
  );
}
