import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/components/AuthProvider';
import { authApi } from '@/api/endpoints';

export function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { login, isAuthenticated } = useAuth();
  const navigate = useNavigate();

  // Declarative redirect, not an imperative navigate() in the render body: calling navigate()
  // during render updates the router while React is rendering this component ("Cannot update a
  // component while rendering a different component") and fires twice under StrictMode. Same
  // pattern Layout.tsx already uses for its unauthenticated redirect.
  if (isAuthenticated) {
    return <Navigate to="/dashboard" replace />;
  }

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);

    if (!username || !password) {
      setError('Molimo unesite korisničko ime i lozinku');
      return;
    }

    setIsSubmitting(true);
    try {
      // Pozovi stvarni auth API. Ako je backend još "stub" (vrati odgovor
      // bez tokena), kreiramo lokalni token tako da aplikacija ostane upotrebljiva.
      const res = await authApi.login(username, password);
      const token = res.token ?? `mock-token-${Date.now()}`;
      await login(token);
      navigate('/dashboard');
    } catch {
      setError('Prijava nije uspjela. Provjerite podatke i pokušajte ponovno.');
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
        background: 'var(--color-bg-primary)',
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--spacing-lg)',
          padding: 'var(--spacing-2xl)',
          background: 'var(--color-bg-secondary)',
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
            color: 'var(--color-in-progress)',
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
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Korisničko ime"
          autoComplete="username"
          style={{
            padding: 'var(--spacing-md)',
            fontSize: 'var(--font-size-lg)',
            background: 'var(--color-bg-primary)',
            border: '2px solid var(--color-bg-highlight)',
            borderRadius: '0.75rem',
            color: 'var(--color-text-primary)',
            outline: 'none',
          }}
        />

        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Lozinka"
          autoComplete="current-password"
          style={{
            padding: 'var(--spacing-md)',
            fontSize: 'var(--font-size-lg)',
            background: 'var(--color-bg-primary)',
            border: '2px solid var(--color-bg-highlight)',
            borderRadius: '0.75rem',
            color: 'var(--color-text-primary)',
            outline: 'none',
          }}
        />

        {error && (
          <p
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
            {error}
          </p>
        )}

        <button
          type="submit"
          style={{
            padding: 'var(--spacing-lg)',
            fontSize: 'var(--font-size-xl)',
            fontWeight: 600,
            background: 'var(--color-in-progress)',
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
