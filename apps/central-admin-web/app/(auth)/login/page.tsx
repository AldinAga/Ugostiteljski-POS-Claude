'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { KeyRound, Lock, LogIn, Mail, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import TurnstileWidget from '@/components/TurnstileWidget';
import { useShake } from '@/hooks/useShake';

export default function LoginPage() {
  const router = useRouter();
  const login = useAuthStore((s) => s.login);
  const verifyMfa = useAuthStore((s) => s.verifyMfa);
  const cancelMfa = useAuthStore((s) => s.cancelMfa);
  const pendingMfaEmail = useAuthStore((s) => s.pendingMfaEmail);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cardRef, shake] = useShake<HTMLDivElement>();

  const mfaStep = pendingMfaEmail !== null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const result = await login(email, password, turnstileToken);
      if (result.mfaRequired) {
        // Stay on this page — the store now holds a pending MFA token and
        // the form below switches to the 6-digit code prompt.
        return;
      }
      router.push('/dashboard');
    } catch {
      setError('Neispravan email ili lozinka.');
      shake();
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      await verifyMfa(code);
      router.push('/dashboard');
    } catch {
      setError('Neispravan kod. Pokušajte ponovo.');
      shake();
    } finally {
      setLoading(false);
    }
  };

  const handleBackToLogin = () => {
    cancelMfa();
    setCode('');
    setError(null);
  };

  if (mfaStep) {
    return (
      <div ref={cardRef} className="login-card">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="login-logo-glow mb-3">
            <ShieldCheck className="h-5 w-5" strokeWidth={2.25} />
          </span>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-white">
            Dvofaktorska verifikacija
          </h2>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Unesite 6-cifreni kod iz vaše aplikacije za autentifikaciju ({pendingMfaEmail}).
          </p>
        </div>

        <form onSubmit={handleVerifyMfa} className="space-y-4">
          <div className="login-field relative">
            <label
              htmlFor="mfa-code"
              className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Kod
            </label>
            <div className="relative">
              <KeyRound className="login-input-icon" />
              <input
                id="mfa-code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
                autoFocus
                className="login-input tracking-widest text-center text-lg"
                placeholder="000000"
              />
            </div>
          </div>

          {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

          <button
            type="submit"
            disabled={loading || code.length !== 6}
            aria-busy={loading}
            className="btn-primary btn-shine press login-submit flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed"
          >
            {loading && <span className="btn-spinner" aria-hidden="true" />}
            {loading ? 'Provjera…' : 'Potvrdi'}
          </button>

          <button
            type="button"
            onClick={handleBackToLogin}
            className="w-full text-sm text-gray-500 dark:text-gray-400 hover:underline"
          >
            Nazad na prijavu
          </button>
        </form>
      </div>
    );
  }

  return (
    <div ref={cardRef} className="login-card">
      <div className="mb-6 flex flex-col items-center text-center">
        <span className="login-logo-glow mb-3">
          <ShieldCheck className="h-5 w-5" strokeWidth={2.25} />
        </span>
        <h2 className="text-xl font-semibold text-gray-900 dark:text-white">Prijava</h2>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="login-field relative">
          <label
            htmlFor="email"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            Email
          </label>
          <div className="relative">
            <Mail className="login-input-icon" />
            <input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="login-input"
              placeholder="admin@central.pos"
            />
          </div>
        </div>

        <div className="login-field relative">
          <label
            htmlFor="password"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            Lozinka
          </label>
          <div className="relative">
            <Lock className="login-input-icon" />
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="login-input"
              placeholder="********"
            />
          </div>
        </div>

        <div className="login-field">
          <TurnstileWidget onToken={(token) => setTurnstileToken(token ?? undefined)} />
        </div>

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

        <button
          type="submit"
          disabled={loading}
          aria-busy={loading}
          className="btn-primary btn-shine press login-submit flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed"
        >
          {loading ? (
            <span className="btn-spinner" aria-hidden="true" />
          ) : (
            <LogIn className="h-4 w-4" strokeWidth={2.25} />
          )}
          {loading ? 'Prijava…' : 'Prijavi se'}
        </button>
      </form>
    </div>
  );
}
