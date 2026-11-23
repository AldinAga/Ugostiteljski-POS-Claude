import { Component, ErrorInfo, ReactNode } from 'react';
import {
  createCrashReporter,
  installGlobalCrashHandlers,
  type CrashReporter,
} from '@/utils/crashReporter';

/**
 * Crash reporter for the POS terminal.
 *
 * Disabled unless VITE_CRASH_REPORT_URL is set. cloud-api does not implement a
 * crash-ingest route yet (see the header of utils/crashReporter.ts and
 * docs/crash-reporting.md for the contract it must implement), so the default
 * build reports nothing rather than spraying 404s at the API. When the route
 * lands, setting the env var is the entire client-side change.
 */
const reporter: CrashReporter = createCrashReporter({
  app: 'pos-web',
  appVersion: import.meta.env.VITE_APP_VERSION || '0.1.0',
  endpoint: import.meta.env.VITE_CRASH_REPORT_URL || undefined,
});

// A crash that happened while the café's uplink was down is queued on the
// device; retry it as soon as the browser says we are back online, and once at
// startup for the reboot-the-tablet case the operator will actually perform.
if (typeof window !== 'undefined' && reporter.enabled) {
  window.addEventListener('online', () => void reporter.flush());
  void reporter.flush();
  // Catches async rejections in event handlers and other errors a render
  // boundary never sees — see docs/crash-reporting.md's "Follow-ups" section.
  installGlobalCrashHandlers(reporter);
}

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
    // Never awaited and never allowed to reject — reporting is best-effort and
    // must not turn a recoverable render error into a dead boundary.
    void reporter.report(error, errorInfo.componentStack ?? undefined);
  }

  /**
   * Re-mounting the subtree is the cheap recovery and is worth offering first:
   * a transient render error (a bad order payload, a stale cached component)
   * usually clears without losing the terminal's session. Reload stays as the
   * bigger hammer.
   */
  private handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  public render() {
    if (this.state.hasError) {
      return (
        this.props.fallback || (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100vh',
              padding: '2rem',
              textAlign: 'center',
              // Inline on purpose: this screen must render even when the stylesheet failed to load.
              backgroundColor: '#0b0d10',
              color: '#f4f1ea',
            }}
          >
            <h1 style={{ marginBottom: '1rem' }}>Nešto je pošlo po zlu</h1>
            <p style={{ marginBottom: '0.5rem', color: '#b4bac3', maxWidth: '32rem' }}>
              Aplikacija je naišla na grešku. Pokušajte ponovo — ako se greška ponovi, osvježite
              stranicu.
            </p>
            {/* The cashier's real question is "did I lose the bill?". Answer it. */}
            <p style={{ marginBottom: '2rem', color: '#b4bac3', maxWidth: '32rem' }}>
              Nezavršeni računi ostaju sačuvani na terminalu.
            </p>
            <div
              style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', justifyContent: 'center' }}
            >
              <button
                onClick={this.handleRetry}
                style={{
                  padding: '1rem 2rem',
                  fontSize: '1.1rem',
                  backgroundColor: '#f5a524',
                  color: '#1a1205',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: 'pointer',
                }}
              >
                Pokušaj ponovo
              </button>
              <button
                onClick={this.handleReload}
                style={{
                  padding: '1rem 2rem',
                  fontSize: '1.1rem',
                  backgroundColor: 'transparent',
                  color: '#f7b955',
                  border: '1px solid #f5a524',
                  borderRadius: '8px',
                  cursor: 'pointer',
                }}
              >
                Osvježi stranicu
              </button>
            </div>
          </div>
        )
      );
    }

    return this.props.children;
  }
}
