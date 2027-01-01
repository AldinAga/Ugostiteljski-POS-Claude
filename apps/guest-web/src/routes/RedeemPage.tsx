import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import axios from 'axios';
import { Logo } from '@/components';
import { UnavailableNotice } from '@/components/UnavailableNotice';
import { isServiceUnavailable } from '@/api/unavailable';
import { useT } from '@/i18n';
import { useSessionStore, type GuestSession } from '@/stores/session';

/**
 * Genuine expiry keeps the menu readable (owner rule), so it is never the blocked page; the server
 * is meant to grant the session then and lock only ordering. Anything else that is a 402 blocks.
 */
function isExpiredOnly(err: unknown): boolean {
  const data = axios.isAxiosError(err)
    ? (err.response?.data as { code?: unknown; reason?: unknown } | undefined)
    : undefined;
  return data?.code === 'subscription_expired' || data?.reason === 'expired';
}

/**
 * Landing screen for the QR code itself (`/t/:token`). Redeems the table's signed token for a
 * scoped guest session (POST /guest/session, see cloud-api's GuestService) and moves straight
 * to the menu -- there is nothing for the guest to do on this screen but wait a moment.
 */
export function RedeemPage() {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const setSession = useSessionStore((state) => state.setSession);
  const { t } = useT();
  // Keys, not text, so the message follows a language switch made while it is on screen.
  const [error, setError] = useState<
    'redeem.invalid' | 'redeem.tableUnavailable' | 'redeem.failed' | null
  >(null);

  // Licence blocked / never activated / module off: a retry cannot help, so say so instead of 'scan failed'.
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!token) {
      setError('redeem.invalid');
      return;
    }
    let cancelled = false;
    axios
      .post<GuestSession>('/api/backend/guest/session', { token })
      .then((response) => {
        if (cancelled) return;
        setSession(response.data);
        navigate('/meni', { replace: true });
      })
      .catch((err) => {
        if (cancelled) return;
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (isServiceUnavailable(err) && !isExpiredOnly(err)) setUnavailable(true);
        else if (status === 401)
          setError('redeem.invalid'); // old, revoked or foreign code
        else setError(status === 404 ? 'redeem.tableUnavailable' : 'redeem.failed');
      });
    return () => {
      cancelled = true;
    };
  }, [token, setSession, navigate]);

  if (unavailable) return <UnavailableNotice />;

  return (
    <main className="redeem-page">
      <h1 className="sr-only">Ugostiteljski POS</h1>
      <Logo wordmark={false} />
      {error ? (
        <p className="redeem-error" role="alert">
          {t(error)}
        </p>
      ) : (
        <p>{t('redeem.connecting')}</p>
      )}
    </main>
  );
}
