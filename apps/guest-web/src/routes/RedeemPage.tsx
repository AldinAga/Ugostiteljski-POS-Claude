import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import axios from 'axios';
import { Logo } from '@/components';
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setError('Nevažeći QR kod.');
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
        setError(
          status === 404
            ? 'Ovaj sto trenutno nije dostupan. Pozovite osoblje.'
            : 'Skeniranje nije uspelo. Pokušajte ponovo ili pozovite osoblje.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [token, setSession, navigate]);

  return (
    <div className="redeem-page">
      <Logo wordmark={false} />
      {error ? (
        <p className="redeem-error" role="alert">
          {error}
        </p>
      ) : (
        <p>Povezivanje…</p>
      )}
    </div>
  );
}
