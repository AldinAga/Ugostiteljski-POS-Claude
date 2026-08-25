'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { classifyApiFailure } from '@/lib/api-error';
import { useMockApi } from '@/lib/env';

/**
 * The three ways this app can fail to show reality, and the one component set that
 * makes each of them unmistakable:
 *
 *   1. `MockModeBanner`          — everything on screen is fabricated (mock mode).
 *   2. `UnavailableBanner`       — this screen's backend route does not exist.
 *   3. `DataErrorState`          — the request failed; this is NOT an empty result.
 *
 * All three use the same amber/red `role="alert"` convention introduced by the
 * notifications page so an operator learns one visual language, not three.
 */

const ALERT_BOX =
  'rounded-lg border-2 border-amber-400 bg-amber-50 dark:bg-amber-900/30 dark:border-amber-600 p-4';

/**
 * App-wide banner for mock mode. Rendered once in the dashboard layout, above every
 * page, because in mock mode *every* number on *every* screen is invented — a per-table
 * marker would leave the stat cards looking authoritative.
 */
export function MockModeBanner() {
  if (!useMockApi()) return null;
  return (
    <div role="alert" data-testid="mock-mode-banner" className={`${ALERT_BOX} mb-6`}>
      <p className="font-bold text-amber-900 dark:text-amber-200">
        DEMO PODACI — cijela aplikacija radi u mock režimu
      </p>
      <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">
        <code className="font-mono">NEXT_PUBLIC_USE_MOCK_API</code> je uključen. Svi tenanti,
        uređaji, pretplate i brojevi na svim stranicama su lokalni demo fixturi, a ne stvarno
        stanje platforme. Ne donosite odluke na osnovu ovih podataka.
      </p>
    </div>
  );
}

/**
 * Page-level banner for a screen whose backend route simply does not exist. Distinct
 * from `DataErrorState` on purpose: an unimplemented route is not an outage, and no
 * amount of retrying or waiting will change it.
 */
export function UnavailableBanner({
  endpoint,
  testId,
  children,
}: {
  endpoint: string;
  testId: string;
  children?: ReactNode;
}) {
  return (
    <div role="alert" data-testid={testId} className={ALERT_BOX}>
      <p className="font-bold text-amber-900 dark:text-amber-200">
        DEMO PODACI — ovo nisu stvarni podaci platforme
      </p>
      <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">
        Endpoint <code className="font-mono">{endpoint}</code> ne postoji. {children}
      </p>
    </div>
  );
}

/**
 * Replaces the table/grid when a request failed. It must never be confused with the
 * "nema rezultata" empty state — that is the whole bug this fixes — so it is red,
 * `role="alert"`, states what went wrong, and only offers "Pokušaj ponovo" when a
 * retry could actually succeed (see `classifyApiFailure`).
 */
export function DataErrorState({
  error,
  onRetry,
  testId = 'data-error',
}: {
  error: unknown;
  onRetry?: () => void;
  testId?: string;
}) {
  const failure = classifyApiFailure(error);

  return (
    <div
      role="alert"
      data-testid={testId}
      data-error-kind={failure.kind}
      className="rounded-lg border-2 border-red-400 bg-red-50 dark:bg-red-900/30 dark:border-red-600 p-6"
    >
      <p className="font-bold text-red-900 dark:text-red-200">{failure.title}</p>
      <p className="mt-1 text-sm text-red-800 dark:text-red-300">{failure.detail}</p>

      {(failure.retryable || failure.requiresLogin) && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {failure.retryable && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors text-sm font-medium"
            >
              Pokušaj ponovo
            </button>
          )}
          {failure.requiresLogin && (
            <Link
              href="/login"
              className="px-4 py-2 border border-red-400 text-red-800 dark:text-red-200 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/50 transition-colors text-sm font-medium"
            >
              Prijavi se ponovo
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

/** The shared spinner every page was already using, extracted so the branches read cleanly. */
export function DataLoadingState() {
  return (
    <div className="flex items-center justify-center py-12" data-testid="data-loading">
      <div className="w-8 h-8 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
    </div>
  );
}
