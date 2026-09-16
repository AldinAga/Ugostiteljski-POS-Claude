import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/components/AuthProvider';

const inputStyle = {
  padding: 'var(--spacing-md)',
  fontSize: 'var(--font-size-lg)',
  background: 'var(--color-bg-primary)',
  border: '2px solid var(--color-bg-highlight)',
  borderRadius: '0.75rem',
  color: 'var(--color-text-primary)',
  outline: 'none',
} as const;

export function Login() {
  const [tenantId, setTenantId] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { login, isAuthenticated, error: authError } = useAuth();
  const navigate = useNavigate();

  if (isAuthenticated) return <Navigate to="/dashboard" replace />;

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (!tenantId || !email || !password) {
      setError('Molimo unesite tenant ID, email i lozinku');
      return;
    }

    setIsSubmitting(true);
    try {
      await login(tenantId, email, password);
      navigate('/dashboard');
    } catch {
      // The store exposes the real-login failure through authError.
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        background:
          'radial-gradient(140% 70% at 50% 0%, rgba(33, 150, 243, 0.1) 0%, transparent 60%), var(--color-bg-primary)',
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--spacing-lg)',
          padding: 'var(--spacing-2xl)',
          background:
            'linear-gradient(165deg, color-mix(in srgb, var(--color-bg-secondary) 80%, var(--color-bg-highlight)), var(--color-bg-secondary))',
          border: '1px solid var(--color-bg-highlight)',
          boxShadow: '0 12px 32px rgba(0, 0, 0, 0.4)',
          borderRadius: '1.5rem',
          minWidth: '400px',
          maxWidth: '90vw',
        }}
      >
        <h1
          style={{
            fontSize: 'var(--font-size-3xl)',
            textAlign: 'center',
            margin: 0,
            background: 'linear-gradient(90deg, var(--color-text-primary), var(--color-in-progress))',
            backgroundClip: 'text',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
          }}
        >
          KDS
        </h1>
        <h2
          style={{
            fontSize: 'var(--font-size-lg)',
            textAlign: 'center',
            margin: 0,
            color: 'var(--color-text-secondary)',
          }}
        >
          Kitchen Display System
        </h2>

        <input
          type="text"
          value={tenantId}
          onChange={(event) => setTenantId(event.target.value)}
          placeholder="Tenant ID"
          autoComplete="organization"
          style={inputStyle}
        />
        <input
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="Email"
          autoComplete="username"
          style={inputStyle}
        />
        <input
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="Lozinka"
          autoComplete="current-password"
          style={inputStyle}
        />

        {(error || authError) && (
          <p
            role="alert"
            style={{
              margin: 0,
              padding: 'var(--spacing-sm)',
              background: 'rgba(244, 67, 54, 0.2)',
              color: 'var(--color-urgent)',
              borderRadius: '0.5rem',
              fontSize: 'var(--font-size-md)',
              textAlign: 'center',
            }}
          >
            {error || authError}
          </p>
        )}

        <button
          type="submit"
          style={{
            padding: 'var(--spacing-lg)',
            fontSize: 'var(--font-size-xl)',
            fontWeight: 600,
            background:
              'linear-gradient(180deg, color-mix(in srgb, var(--color-in-progress) 75%, white), var(--color-in-progress))',
            color: 'white',
            border: 'none',
            borderRadius: '0.75rem',
            cursor: 'pointer',
            minHeight: 'var(--touch-target-min)',
            opacity: isSubmitting ? 0.7 : 1,
          }}
          disabled={isSubmitting}
        >
          {isSubmitting ? 'Prijava…' : 'Prijava'}
        </button>
      </form>
    </div>
  );
}
