import { Navigate } from 'react-router-dom';
import { usePairingStore } from '@/stores/pairingStore';
import { useAuthStore } from '@/stores/authStore';
import { isHandingBackToStartPage } from '@/utils/afterPaired';
import { WaitingForApproval } from '@/components/WaitingForApproval';

/**
 * The screen before everything else on the gateway origin: "Čeka odobrenje". The kitchen screen
 * has no staff login; it asks the gateway to be approved and shows the number the owner compares
 * (components/WaitingForApproval). Once approved it hands its address to the cloud start page,
 * once. Typed pairing codes are retired, so there is no code entry and a #kod= address is not
 * redeemed.
 */
export function Pairing() {
  const error = usePairingStore((s) => s.error);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);

  // An already-paired screen has no business here (a bookmarked /login, a second tab).
  // Not while the screen is being sent to the start page (afterPaired): that must not be raced.
  if (isAuthenticated && !isHandingBackToStartPage()) return <Navigate to="/dashboard" replace />;

  return <WaitingForApproval notice={error} />;
}
