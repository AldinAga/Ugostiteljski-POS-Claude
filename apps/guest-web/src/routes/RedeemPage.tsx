import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import axios from 'axios';
import { API_BASE } from '@/api/client';
import { Logo } from '@/components';
import { useT } from '@/i18n';
import { useSessionStore, type GuestSession } from '@/stores/session';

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

  useEffect(() => {
    if (!token) {
      setError('redeem.invalid');
      return;
    }
    let cancelled = false;
    axios
      .post<GuestSession>(`${API_BASE}/guest/session`, { token })
      .then((response) => {
        if (cancelled) return;
        setSession(response.data);
        navigate('/meni', { replace: true });
      })
      .catch((err) => {
        if (cancelled) return;
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        setError(status === 404 ? 'redeem.tableUnavailable' : 'redeem.failed');
      });
    return () => {
      cancelled = true;
    };
  }, [token, setSession, navigate]);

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
