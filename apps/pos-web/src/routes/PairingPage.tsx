import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo } from '@/components';
import { usePairingStore } from '@/stores';
import { servedByGateway } from '@/utils/gatewayMode';
import { WaitingForApproval } from '@/features/pairing/WaitingForApproval';
import { isHandingBackToStartPage } from '@/features/pairing/afterPaired';

/**
 * Terminal pairing — the screen BEFORE the front door.
 *
 * pos-web cannot function unpaired: orders, payments, printing and fiscalization all go through
 * the Site Gateway, and every gateway route is behind a default-deny device-auth hook. So this
 * screen is blocking by design (see PairingGuard in App.tsx) rather than a settings page someone
 * might never visit.
 *
 * There are no typed codes any more. On the gateway origin (served at /kasa/) the till asks the
 * gateway to be approved and shows the number the owner compares ("Čeka odobrenje",
 * features/pairing). The legacy cloud-served build cannot ask: a pairing request is a same-origin
 * call to the gateway, so it says where the till lives now instead.
 */
export function PairingPage() {
  const navigate = useNavigate();
  const { isPaired, error } = usePairingStore();

  // An already-paired terminal has no business here (a bookmarked /pairing, or a second tab that
  // paired first). Not while the till is being sent to the start page (afterPaired): that
  // navigation must not be raced.
  useEffect(() => {
    if (isPaired && !isHandingBackToStartPage()) navigate('/', { replace: true });
  }, [isPaired, navigate]);

  if (servedByGateway()) {
    // Paired (just approved, or a bookmarked /pairing): the redirect above is on its way, and the
    // approval screen must not mount, or it would ask the gateway for a request nobody needs.
    if (isPaired) return <div className="login-page" />;
    return <WaitingForApproval notice={error} />;
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <Logo className="login-logo" wordmark={false} />
        <h1 className="gradient-heading">Kasa se povezuje preko gateway-a</h1>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <p>
          Na ovom uređaju otvorite adresu sa nalepnice gateway-a. Kasa će zatražiti odobrenje, a
          vlasnik ili menadžer je odobri u Upravljanju lokalom → Povezivanje restorana.
        </p>
      </div>
    </div>
  );
}
