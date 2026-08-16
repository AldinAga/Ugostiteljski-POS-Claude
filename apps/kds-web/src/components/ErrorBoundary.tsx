import { Component, ErrorInfo, ReactNode } from "react";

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
    console.error("KDS Error Boundary caught an error:", error, errorInfo);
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
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: "100vh",
            padding: "2rem",
            background: "var(--color-bg-primary)",
            color: "var(--color-text-primary)",
          }}
        >
          <h1 style={{ fontSize: "3rem", marginBottom: "1rem" }}>
            KDS Greška
          </h1>
          <p style={{ fontSize: "1.5rem", marginBottom: "2rem", textAlign: "center" }}>
            Dogodila se greška. Molimo pokušajte ponovno.
          </p>
          {this.state.error && (
            <pre
              style={{
                fontSize: "1rem",
                padding: "1rem",
                background: "var(--color-bg-secondary)",
                borderRadius: "0.5rem",
                maxWidth: "80%",
                overflow: "auto",
                marginBottom: "2rem",
              }}
            >
              {this.state.error.message}
            </pre>
          )}
          <button
            onClick={this.handleRetry}
            style={{
              padding: "1rem 2rem",
              fontSize: "1.5rem",
              background: "var(--color-in-progress)",
              color: "white",
              border: "none",
              borderRadius: "0.5rem",
              cursor: "pointer",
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
