import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/components/AuthProvider';
import { useShake } from '@/hooks/useShake';
import styles from './Login.module.css';

// kds-web has no lucide-react dependency -- small inline SVGs (same visual style) rather
// than pulling in a new package for three icons.
function BuildingIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="4" y="2" width="16" height="20" rx="1" />
      <path d="M9 22v-4h6v4M8 6h.01M12 6h.01M16 6h.01M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01" />
    </svg>
  );
}
function MailIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}
function LockIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

export function Login() {
  const [tenantId, setTenantId] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { login, isAuthenticated, error: authError } = useAuth();
  const navigate = useNavigate();
  const [cardRef, shake] = useShake<HTMLFormElement>();

  if (isAuthenticated) return <Navigate to="/dashboard" replace />;

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (!tenantId || !email || !password) {
      setError('Molimo unesite ID klijenta, email i lozinku');
      shake();
      return;
    }

    setIsSubmitting(true);
    try {
      await login(tenantId, email, password);
      navigate('/dashboard');
    } catch {
      // The store exposes the real-login failure through authError.
      shake();
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className={styles.page}>
      <form ref={cardRef} onSubmit={handleSubmit} className={styles.card}>
        <h1 className={styles.title}>KDS</h1>
        <h2 className={styles.subtitle}>Kuhinjski ekran</h2>

        <div className={styles.field}>
          <BuildingIcon className={styles.fieldIcon} />
          <input
            type="text"
            value={tenantId}
            onChange={(event) => setTenantId(event.target.value)}
            placeholder="ID klijenta"
            autoComplete="organization"
            className={styles.input}
          />
        </div>
        <div className={styles.field}>
          <MailIcon className={styles.fieldIcon} />
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="Email"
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
            autoComplete="current-password"
            className={styles.input}
          />
        </div>

        {(error || authError) && (
          <p role="alert" className={styles.error}>
            {error || authError}
          </p>
        )}

        <button type="submit" className={styles.submit} disabled={isSubmitting} aria-busy={isSubmitting}>
          {isSubmitting && <span className={styles.spinner} aria-hidden="true" />}
          {isSubmitting ? 'Prijava…' : 'Prijava'}
        </button>
      </form>
    </div>
  );
}
