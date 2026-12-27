'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { KeyRound, Lock, Mail, UtensilsCrossed } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useShake } from '@/hooks/useShake';

const MIN_PASSWORD_LENGTH = 12;

// Wording for the codes the server answers with. Unknown codes fall back to the server's own
// (already Serbian) message, then to a generic line.
const ERROR_MESSAGES: Record<string, string> = {
  invite_invalid: 'E-pošta ili kod iz pozivnice nisu ispravni.',
  invite_locked: 'Previše pogrešnih pokušaja. Pozivnica je zaključana, obratite se podršci.',
  invite_used: 'Ova pozivnica je već iskorišćena. Ako ste nalog već aktivirali, prijavite se.',
  invite_expired: 'Pozivnica je istekla. Zatražite novu.',
  subscription_not_live: 'Pretplata za ovaj lokal trenutno nije aktivna.',
  password_too_weak: `Lozinka mora imati najmanje ${MIN_PASSWORD_LENGTH} znakova.`,
  parent_unavailable: 'Centralni admin trenutno nije dostupan, pokušajte ponovo.',
};

// The route's own throttle (5 per minute) answers 429 with an English body and no code; the
// server's coded 429 (activation_busy) carries its own Serbian message and is not matched here.
const TOO_MANY_REQUESTS = 'Previše pokušaja. Sačekajte minut i pokušajte ponovo.';

function messageFor(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  if (code === undefined && (err as { status?: unknown } | null)?.status === 429) {
    return TOO_MANY_REQUESTS;
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Aktivacija nije uspela. Pokušajte ponovo.';
}

export default function ActivationPage() {
  const router = useRouter();
  const activateOwner = useAuthStore((s) => s.activateOwner);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cardRef, shake] = useShake<HTMLDivElement>();
  // State updates are asynchronous, so two submits in the same tick would both see
  // `loading === false`. A ref flips synchronously and keeps the second one out; a second
  // request would only burn one of the invite's five attempts.
  const inFlight = useRef(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;

    // Checked here so a short or mistyped password never reaches the server.
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(ERROR_MESSAGES.password_too_weak);
      shake();
      return;
    }
    if (password !== confirm) {
      setError('Lozinke se ne poklapaju.');
      shake();
      return;
    }

    inFlight.current = true;
    setError(null);
    setLoading(true);
    try {
      await activateOwner(email, code, password);
      // `(dashboard)` is a route group: the dashboard home is '/'.
      router.push('/');
    } catch (err) {
      setError(messageFor(err));
      shake();
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  };

  return (
    <div ref={cardRef} className="login-card">
      <div className="mb-6 flex flex-col items-center text-center">
        <span className="login-logo-glow mb-3">
          <UtensilsCrossed className="h-5 w-5" strokeWidth={2.25} />
        </span>
        <h2 className="text-xl font-semibold text-gray-900 dark:text-white">Aktivacija naloga</h2>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
          Unesite e-poštu i kod iz pozivnice koju ste dobili od Centralnog admina i izaberite
          lozinku.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="login-field relative">
          <label
            htmlFor="email"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            E-pošta
          </label>
          <div className="relative">
            <Mail className="login-input-icon" />
            <input
              id="email"
              type="email"
              autoComplete="email"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'aktivacija-greska' : undefined}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="login-input min-h-11"
            />
          </div>
        </div>

        <div className="login-field relative">
          <label
            htmlFor="code"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Kod iz pozivnice
          </label>
          <div className="relative">
            <KeyRound className="login-input-icon" />
            <input
              id="code"
              type="text"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'aktivacija-greska' : undefined}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              className="login-input min-h-11"
            />
          </div>
        </div>

        <div className="login-field relative">
          <label
            htmlFor="password"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Nova lozinka
          </label>
          <div className="relative">
            <Lock className="login-input-icon" />
            <input
              id="password"
              type="password"
              autoComplete="new-password"
              aria-invalid={error ? true : undefined}
              aria-describedby={
                error ? 'aktivacija-lozinka-uputa aktivacija-greska' : 'aktivacija-lozinka-uputa'
              }
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="login-input min-h-11"
            />
          </div>
          <p
            id="aktivacija-lozinka-uputa"
            className="mt-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Najmanje {MIN_PASSWORD_LENGTH} znakova.
          </p>
        </div>

        <div className="login-field relative">
          <label
            htmlFor="confirm"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Potvrda lozinke
          </label>
          <div className="relative">
            <Lock className="login-input-icon" />
            <input
              id="confirm"
              type="password"
              autoComplete="new-password"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'aktivacija-greska' : undefined}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
              className="login-input min-h-11"
            />
          </div>
        </div>

        {error && (
          <p id="aktivacija-greska" role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={loading}
          aria-busy={loading}
          className="btn-primary btn-shine press login-submit flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed"
        >
          {loading ? <span className="btn-spinner" aria-hidden="true" /> : null}
          {loading ? 'Aktivacija…' : 'Aktiviraj nalog'}
        </button>

        <p className="text-center text-sm text-gray-600 dark:text-gray-400">
          Već imate nalog?{' '}
          <Link
            href="/login"
            className="font-medium text-primary-600 hover:underline dark:text-primary-400"
          >
            Prijavite se
          </Link>
        </p>
      </form>
    </div>
  );
}
