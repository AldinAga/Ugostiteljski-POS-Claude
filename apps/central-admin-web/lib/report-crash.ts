import { createCrashReporter, type CrashReporter } from '@/lib/crash-reporter';
import { getCrashReportUrl } from '@/lib/env';

/**
 * The app's single crash reporter, shared by `app/error.tsx` (route-segment
 * boundary) and `app/global-error.tsx` (root boundary) so both produce the
 * same payload and share one offline queue.
 *
 * Disabled unless NEXT_PUBLIC_CRASH_REPORT_URL is set. cloud-api has no
 * crash-ingest route yet — see docs/crash-reporting.md for the contract it
 * must implement — so the default build reports nothing rather than sending
 * every operator's browser at an endpoint that 404s.
 */
const reporter: CrashReporter = createCrashReporter({
  app: 'central-admin-web',
  appVersion: process.env.NEXT_PUBLIC_APP_VERSION || '0.1.0',
  endpoint: getCrashReportUrl() || undefined,
});

let flushWired = false;

/**
 * Fire-and-forget. Safe to call from a `useEffect` in an error boundary: it
 * never throws and never returns a promise the caller has to handle.
 */
export function reportCrash(error: unknown, componentStack?: string): void {
  // These boundaries are the only place a crash is observed, so wire the
  // drain here rather than in the root layout — the layout is exactly what
  // may have failed.
  if (!flushWired && typeof window !== 'undefined' && reporter.enabled) {
    flushWired = true;
    window.addEventListener('online', () => void reporter.flush());
    void reporter.flush();
  }
  void reporter.report(error, componentStack);
}

export { reporter as crashReporter };
