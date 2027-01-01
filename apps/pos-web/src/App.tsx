import { useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { ErrorBoundary, OrderReadyToast } from '@/components';
import { Footer } from '@/components/Footer';
import { LicenceExpiryBanner } from '@/components/LicenceExpiryBanner';
import { TrialBadge } from '@/components/TrialBadge';
import { MigrationBanner } from '@/components/MigrationBanner';
import { UnfiscalizedSaleBanner } from '@/components/UnfiscalizedSaleBanner';
import { PfrOutageBanner } from '@/features/fiscal/PfrOutageBanner';
import { useAuthStore, useCartStore, usePairingStore } from '@/stores';
import { useOrderReadyNotifications, useTheme } from '@/hooks';
import { appBasePath } from '@/utils/gatewayMode';
import { useGuestRequestsRefresh } from '@/hooks/useGuestRequestsRefresh';
import {
  CustomerDisplayPage,
  FiscalProfilePage,
  LoginPage,
  OrdersPage,
  PairingPage,
  PaymentPage,
  RecentReceiptsPage,
  TablesPage,
  TestModePage,
} from '@/routes';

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

/**
 * Guards the ordering/payment screens against being reached without a table selected first
 * — a direct URL, a stale bookmark, or a browser-back after the cart's reset() already
 * cleared `tableId`. Sits inside AuthGuard: whether a table is picked is shift state, not
 * credential state.
 */
function TableGuard({ children }: { children: React.ReactNode }) {
  const tableId = useCartStore((state) => state.tableId);

  if (!tableId) {
    return <Navigate to="/tables" replace />;
  }

  return <>{children}</>;
}

/**
 * The migration banner belongs on the till, not on the guest-facing second screen, which is
 * a mirror window with nothing for staff to act on.
 */
function MigrationBannerSlot() {
  const { pathname } = useLocation();
  return pathname === '/customer-display' ? null : <MigrationBanner />;
}

/** The expiry heads-up is for the till itself, not for the guest mirror or the pairing screen. */
function LicenceExpiryBannerSlot() {
  const { pathname } = useLocation();
  return pathname === '/customer-display' || pathname === '/pairing' ? null : (
    <>
      <LicenceExpiryBanner />
      <TrialBadge />
    </>
  );
}

export function App() {
  const checkAuth = useAuthStore((state) => state.checkAuth);
  // Applies the stored 'light'/'dark' class to <html> on boot (see useTheme.ts); the
  // ThemeToggle in the screen headers flips the same shared store.
  useTheme();

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // KDS "order ready for pickup" toast (FAZA 3 §56) and guest-request pushes share
  // one socket; both no-op until authenticated.
  useOrderReadyNotifications();
  // 15 s REST safety net for guest requests (feature #4).
  useGuestRequestsRefresh();

  return (
    <ErrorBoundary>
      <OrderReadyToast />
      {/* '/kasa' behind the site gateway, otherwise the root. */}
      <BrowserRouter basename={appBasePath() || undefined}>
        {/* Inside the router: it hides itself on the payment screen (see Footer.tsx). */}
        <Footer />
        <MigrationBannerSlot />
        <LicenceExpiryBannerSlot />
        <UnfiscalizedSaleBanner />
        <PfrOutageBanner />
        <Routes>
          {/* The one route that must stay reachable without a credential. */}
          <Route path="/pairing" element={<PairingPage />} />
          {/*
            Second-screen mirror, opened as its own window on the same terminal (see
            utils/customerDisplayChannel.ts). No guard: it makes no API call and carries no
            device/employee credential, only a same-origin broadcast of what the guest can
            already see on the register.
          */}
          <Route path="/customer-display" element={<CustomerDisplayPage />} />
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
                  <Navigate to="/tables" replace />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/tables"
            element={
              <PairingGuard>
                <AuthGuard>
                  <TablesPage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/fiscal"
            element={
              <PairingGuard>
                <AuthGuard>
                  <RecentReceiptsPage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/fiscal/profile"
            element={
              <PairingGuard>
                <AuthGuard>
                  <FiscalProfilePage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/fiscal/test-mode"
            element={
              <PairingGuard>
                <AuthGuard>
                  <TestModePage />
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/orders"
            element={
              <PairingGuard>
                <AuthGuard>
                  <TableGuard>
                    <OrdersPage />
                  </TableGuard>
                </AuthGuard>
              </PairingGuard>
            }
          />
          <Route
            path="/payment"
            element={
              <PairingGuard>
                <AuthGuard>
                  <TableGuard>
                    <PaymentPage />
                  </TableGuard>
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
