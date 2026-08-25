import { useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ErrorBoundary, OrderReadyToast } from '@/components';
import { useAuthStore, usePairingStore } from '@/stores';
import { useOrderReadyNotifications } from '@/hooks';
import { LoginPage, OrdersPage, PairingPage, PaymentPage } from '@/routes';

/**
 * Blocks the whole app until the terminal holds a Site Gateway device credential.
 *
 * Wraps /login as well as the authenticated screens, and that is deliberate: an unpaired
 * terminal can still authenticate a cashier against cloud-api, but the very first thing that
 * cashier does — open an order — goes to the gateway and 401s. Letting them log in first would
 * turn a clear "pair this terminal" instruction into a confusing failure two taps later.
 *
 * Sits OUTSIDE AuthGuard because pairing is a property of the till, not of the shift: it is done
 * once at install by whoever sets the terminal up, and survives every sign-out afterwards.
 */
function PairingGuard({ children }: { children: React.ReactNode }) {
  const isPaired = usePairingStore((state) => state.isPaired);

  if (!isPaired) {
    return <Navigate to="/pairing" replace />;
  }

  return <>{children}</>;
}

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuthStore();

  if (isLoading) {
    return <div className="app-loading">Učitavanje…</div>;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
}

export function App() {
  const checkAuth = useAuthStore((state) => state.checkAuth);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // KDS "order ready for pickup" toast (FAZA 3 §56) — connects/subscribes
  // only once authenticated (the hook itself no-ops otherwise).
  useOrderReadyNotifications();

  return (
    <ErrorBoundary>
      <OrderReadyToast />
      <BrowserRouter>
        <Routes>
          {/* The one route that must stay reachable without a credential. */}
          <Route path="/pairing" element={<PairingPage />} />
          <Route
            path="/login"
            element={
              <PairingGuard>
                <LoginPage />
              </PairingGuard>
            }
          />
          <Route
            path="/"
            element={
              <PairingGuard>
                <AuthGuard>
                  <Navigate to="/orders" replace />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/orders"
            element={
              <PairingGuard>
                <AuthGuard>
                  <OrdersPage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/payment"
            element={
              <PairingGuard>
                <AuthGuard>
                  <PaymentPage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
