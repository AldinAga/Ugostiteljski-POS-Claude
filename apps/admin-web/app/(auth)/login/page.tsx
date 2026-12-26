'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Lock, LogIn, Mail, UtensilsCrossed } from 'lucide-react';
import { TenantChoiceRequiredError, useAuthStore } from '@/stores/auth-store';
import TurnstileWidget from '@/components/TurnstileWidget';
import { useShake } from '@/hooks/useShake';

export default function LoginPage() {
  const router = useRouter();
  const login = useAuthStore((s) => s.login);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Set when the same credentials open several restaurants (409 from the server).
  const [choices, setChoices] = useState<Array<{ id: string; name: string }> | null>(null);
  // A Turnstile token is single use: after a 409 the widget is remounted for a fresh one.
  const [widgetKey, setWidgetKey] = useState(0);
  // Whether the server has Turnstile on, as reported by the widget. When it is, a request needs
  // a fresh token, so the restaurant buttons wait for one.
  const [turnstileEnabled, setTurnstileEnabled] = useState(false);
  const choiceHeadingRef = useRef<HTMLHeadingElement>(null);
  const [cardRef, shake] = useShake<HTMLDivElement>();

  const attempt = async (tenantId?: string) => {
    setError(null);
    setLoading(true);
    try {
      if (tenantId) await login(email, password, turnstileToken, tenantId);
      else await login(email, password, turnstileToken);
      // `(dashboard)` is a route group, so the dashboard home lives at '/',
      // not '/dashboard'.
      router.push('/');
    } catch (err) {
      if (err instanceof TenantChoiceRequiredError) {
        setChoices(err.tenants);
        setTurnstileToken(undefined);
        setWidgetKey((k) => k + 1);
      } else {
        setError(err instanceof Error ? err.message : 'Neispravan email ili lozinka.');
        // The server has already consumed this token (or refused it): never send it again.
        setTurnstileToken(undefined);
        setWidgetKey((k) => k + 1);
        shake();
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void attempt();
  };

  // Keyboard and screen-reader users land on the new step, not on a vanished form.
  useEffect(() => {
    if (choices) choiceHeadingRef.current?.focus();
  }, [choices]);

  if (choices) {
    return (
      <div ref={cardRef} className="login-card">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="login-logo-glow mb-3">
            <UtensilsCrossed className="h-5 w-5" strokeWidth={2.25} />
          </span>
          <h2
            id="choice-heading"
            ref={choiceHeadingRef}
            tabIndex={-1}
            className="text-xl font-semibold text-gray-900 outline-none dark:text-white"
          >
            Izaberite restoran
          </h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Ovaj nalog postoji u više restorana.
          </p>
        </div>
        <div role="group" aria-labelledby="choice-heading" className="space-y-2">
          {choices.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={loading || (turnstileEnabled && !turnstileToken)}
              onClick={() => void attempt(t.id)}
              className="btn-primary press flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed"
            >
              {t.name}
            </button>
          ))}
        </div>
        {/* Fresh Turnstile challenge for the second request (a token is single use). */}
        <div className="login-field mt-4">
          <TurnstileWidget
            key={widgetKey}
            onToken={(token) => setTurnstileToken(token ?? undefined)}
            onEnabled={setTurnstileEnabled}
          />
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        <button
          type="button"
          onClick={() => {
            setChoices(null);
            setError(null);
          }}
          className="mt-4 w-full text-center text-sm font-medium text-primary-600 hover:underline dark:text-primary-400"
        >
          Nazad
        </button>
      </div>
    );
  }

  return (
    <div ref={cardRef} className="login-card">
      <div className="mb-6 flex flex-col items-center text-center">
        <span className="login-logo-glow mb-3">
          <UtensilsCrossed className="h-5 w-5" strokeWidth={2.25} />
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
              autoComplete="username"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'login-error' : undefined}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="login-input min-h-11"
              placeholder="admin@pos.local"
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
              autoComplete="current-password"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'login-error' : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="login-input min-h-11"
              placeholder="••••••••"
            />
          </div>
        </div>

        <div className="login-field">
          <TurnstileWidget
            key={widgetKey}
            onToken={(token) => setTurnstileToken(token ?? undefined)}
            onEnabled={setTurnstileEnabled}
          />
        </div>

        {error && (
          <p id="login-error" role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}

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

        <p className="text-center text-sm text-gray-600 dark:text-gray-400">
          Imate pozivnicu za novi lokal?{' '}
          <Link
            href="/aktivacija"
            className="font-medium text-primary-600 hover:underline dark:text-primary-400"
          >
            Aktivirajte nalog
          </Link>
        </p>
      </form>
    </div>
  );
}
