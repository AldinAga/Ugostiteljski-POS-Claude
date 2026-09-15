import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo } from '@/components';
import { useSessionStore } from '@/stores/session';

/** Reached at `/` -- normally never directly (the QR code points at `/t/:token`), except a
 *  bookmarked/reopened tab. Sends an existing session straight to the menu; otherwise this is
 *  the honest dead end: without a table token there is no tenant/location to show a menu for. */
export function LandingPage() {
  const navigate = useNavigate();
  const session = useSessionStore((state) => state.session);

  useEffect(() => {
    if (session) navigate('/meni', { replace: true });
  }, [session, navigate]);

  if (session) return null;

  return (
    <div className="redeem-page">
      <Logo wordmark={false} />
      <p>Skenirajte QR kod na stolu da biste videli meni.</p>
    </div>
  );
}
