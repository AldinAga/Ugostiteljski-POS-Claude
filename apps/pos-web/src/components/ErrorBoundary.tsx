import { Component, ErrorInfo, ReactNode } from 'react';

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
  }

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
              backgroundColor: '#0f0f1a',
              color: '#fff',
            }}
          >
            <h1 style={{ marginBottom: '1rem' }}>Nešto je pošlo po zlu</h1>
            <p style={{ marginBottom: '2rem', color: '#888' }}>
              Aplikacija je naišla na grešku. Pokušajte osvježiti stranicu.
            </p>
            <button
              onClick={() => window.location.reload()}
              style={{
                padding: '1rem 2rem',
                fontSize: '1.1rem',
                backgroundColor: '#4a9eff',
                color: '#fff',
                border: 'none',
                borderRadius: '8px',
                cursor: 'pointer',
              }}
            >
              Osvježi stranicu
            </button>
          </div>
        )
      );
    }

    return this.props.children;
  }
}
