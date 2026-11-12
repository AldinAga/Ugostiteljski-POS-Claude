import { Component, ErrorInfo, ReactNode } from 'react';
import {
  createCrashReporter,
  installGlobalCrashHandlers,
  redactText,
  type CrashReporter,
} from '@/utils/crashReporter';

/**
 * Crash reporter for the kitchen display.
 *
 * Disabled unless VITE_CRASH_REPORT_URL is set. cloud-api does not implement a
 * crash-ingest route yet (see the header of utils/crashReporter.ts and
 * docs/crash-reporting.md for the contract it must implement), so the default
 * build reports nothing rather than spraying 404s at the API.
 */
const reporter: CrashReporter = createCrashReporter({
  app: 'kds-web',
  appVersion: import.meta.env.VITE_APP_VERSION || '0.1.0',
  endpoint: import.meta.env.VITE_CRASH_REPORT_URL || undefined,
});

// The KDS screen is unattended and its uplink is the first thing to go in a
// busy kitchen. Retry queued reports when the browser says we are back online,
// and once at startup for the someone-power-cycled-the-screen case.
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
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('KDS Error Boundary caught an error:', error, errorInfo);
    // Best-effort and never awaited: reporting must not turn a recoverable
    // render error into a dead boundary.
    void reporter.report(error, errorInfo.componentStack ?? undefined);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
  };

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100vh',
            padding: '2rem',
            background: 'var(--color-bg-primary)',
            color: 'var(--color-text-primary)',
          }}
        >
          <h1 style={{ fontSize: '3rem', marginBottom: '1rem' }}>KDS Greška</h1>
          <p style={{ fontSize: '1.5rem', marginBottom: '2rem', textAlign: 'center' }}>
            Dogodila se greška. Molimo pokušajte ponovno — narudžbe se ne gube, ponovo se učitavaju
            sa servera.
          </p>
          {this.state.error && (
            <pre
              style={{
                fontSize: '1rem',
                padding: '1rem',
                background: 'var(--color-bg-secondary)',
                borderRadius: '0.5rem',
                maxWidth: '80%',
                overflow: 'auto',
                marginBottom: '2rem',
              }}
            >
              {/*
                This screen hangs on a kitchen wall in view of anyone, and an
                error message is free text that can carry a credential — an
                axios failure renders as "Request failed ... Bearer eyJ…".
                Same scrub as the crash payload gets.
              */}
              {redactText(this.state.error.message)}
            </pre>
          )}
          <button
            onClick={this.handleRetry}
            style={{
              padding: '1rem 2rem',
              fontSize: '1.5rem',
              background: 'var(--color-accent-fill)',
              color: 'var(--color-on-accent)',
              border: 'none',
              borderRadius: '0.5rem',
              cursor: 'pointer',
            }}
          >
            Pokušaj ponovno
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
