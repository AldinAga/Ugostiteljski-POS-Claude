'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/stores/auth-store';

export default function LoginPage() {
  const router = useRouter();
  const login = useAuthStore((s) => s.login);
  const verifyMfa = useAuthStore((s) => s.verifyMfa);
  const cancelMfa = useAuthStore((s) => s.cancelMfa);
  const pendingMfaEmail = useAuthStore((s) => s.pendingMfaEmail);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const mfaStep = pendingMfaEmail !== null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const result = await login(email, password);
      if (result.mfaRequired) {
        // Stay on this page — the store now holds a pending MFA token and
        // the form below switches to the 6-digit code prompt.
        return;
      }
      router.push('/dashboard');
    } catch {
      setError('Neispravan email ili lozinka.');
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
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8">
        <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">
          Dvofaktorska verifikacija
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-6">
          Unesite 6-cifreni kod iz vaše aplikacije za autentifikaciju ({pendingMfaEmail}).
        </p>

        <form onSubmit={handleVerifyMfa} className="space-y-4">
          <div>
            <label
              htmlFor="mfa-code"
              className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Kod
            </label>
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
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500 dark:bg-gray-700 dark:text-white tracking-widest text-center text-lg"
              placeholder="000000"
            />
          </div>

          {error && (
            <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
          )}

          <button
            type="submit"
            disabled={loading || code.length !== 6}
            className="w-full px-4 py-2 bg-primary-600 text-white rounded-md hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {loading ? 'Provera...' : 'Potvrdi'}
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
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-8">
      <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-6">
        Prijava
      </h2>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label
            htmlFor="email"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            Email
          </label>
          <input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500 dark:bg-gray-700 dark:text-white"
            placeholder="admin@central.pos"
          />
        </div>

        <div>
          <label
            htmlFor="password"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            Lozinka
          </label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500 dark:bg-gray-700 dark:text-white"
            placeholder="********"
          />
        </div>

        {error && (
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <button
          type="submit"
          disabled={loading}
          className="w-full px-4 py-2 bg-primary-600 text-white rounded-md hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {loading ? 'Prijava...' : 'Prijavi se'}
        </button>
      </form>
    </div>
  );
}
