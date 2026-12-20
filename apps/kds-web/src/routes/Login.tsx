import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/components/AuthProvider';
import { useShake } from '@/hooks/useShake';
import { TenantChoiceRequiredError, type TenantChoice } from '@/stores/authStore';
import { Pairing } from './Pairing';
import { servedByGateway } from '@/utils/gatewayMode';
import styles from './Login.module.css';

// kds-web has no lucide-react dependency -- small inline SVGs (same visual style) rather
// than pulling in a new package for three icons.
function MailIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}
function LockIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

function EmailLogin() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Set when the same credentials open several restaurants (409 from the server).
  const [choices, setChoices] = useState<TenantChoice[] | null>(null);
  const { login, isAuthenticated, error: authError } = useAuth();
  const navigate = useNavigate();
  const [cardRef, shake] = useShake<HTMLFormElement>();

  if (isAuthenticated) return <Navigate to="/dashboard" replace />;

  const attempt = async (tenantId?: string): Promise<void> => {
    setError(null);
    if (!email || !password) {
      setError('Molimo unesite email i lozinku');
      shake();
      return;
    }

    setIsSubmitting(true);
    try {
      await login(email, password, tenantId);
      navigate('/dashboard');
    } catch (err) {
      if (err instanceof TenantChoiceRequiredError) {
        setChoices(err.tenants);
      } else {
        // The store exposes the real-login failure through authError.
        shake();
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    void attempt();
  };

  if (choices) {
    return (
      <div className={styles.page}>
        <div className={styles.card}>
          <h1 className={styles.title}>KDS</h1>
          <h2 className={styles.subtitle}>Izaberite restoran</h2>
          <div role="group" aria-label="Restorani" style={{ display: 'grid', gap: '0.75rem' }}>
            {choices.map((tenant) => (
              <button
                key={tenant.id}
                type="button"
                className={styles.submit}
                disabled={isSubmitting}
                onClick={() => void attempt(tenant.id)}
              >
                {tenant.name}
              </button>
            ))}
          </div>
          {(error || authError) && (
            <p role="alert" className={styles.error}>
              {error || authError}
            </p>
          )}
          <button
            type="button"
            className={styles.submit}
            onClick={() => {
              setChoices(null);
              setError(null);
            }}
          >
            Nazad
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <form ref={cardRef} onSubmit={handleSubmit} className={styles.card}>
        <h1 className={styles.title}>KDS</h1>
        <h2 className={styles.subtitle}>Kuhinjski ekran</h2>

        <div className={styles.field}>
          <MailIcon className={styles.fieldIcon} />
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="Email"
            aria-label="Email"
            autoComplete="username"
            className={styles.input}
          />
        </div>
        <div className={styles.field}>
          <LockIcon className={styles.fieldIcon} />
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Lozinka"
            aria-label="Lozinka"
            autoComplete="current-password"
            className={styles.input}
          />
        </div>

        {(error || authError) && (
          <p role="alert" className={styles.error}>
            {error || authError}
          </p>
        )}

        <button
          type="submit"
          className={styles.submit}
          disabled={isSubmitting}
          aria-busy={isSubmitting}
        >
          {isSubmitting && <span className={styles.spinner} aria-hidden="true" />}
          {isSubmitting ? 'Prijava…' : 'Prijava'}
        </button>
      </form>
    </div>
  );
}

/**
 * Behind the gateway the kitchen screen has no staff login: this route is the pairing screen
 * ("Čeka odobrenje"). The email form stays for the cloud-served build.
 */
export function Login() {
  return servedByGateway() ? <Pairing /> : <EmailLogin />;
}
