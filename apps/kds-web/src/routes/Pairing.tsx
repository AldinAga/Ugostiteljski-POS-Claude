import { useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { useShake } from '@/hooks/useShake';
import { usePairingStore } from '@/stores/pairingStore';
import { useAuthStore } from '@/stores/authStore';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { buildHandbackUrl, goToStartPage } from '@/utils/startPage';
import { WaitingForApproval } from '@/components/WaitingForApproval';
import loginStyles from './Login.module.css';
import styles from './Pairing.module.css';

const MAX_TYPED_CODE_LENGTH = 16;

/** Reads `#kod=<code>` from the address and takes it out, so it is not left in history. */
function takeCodeFromFragment(): string | null {
  const match = window.location.hash.match(/^#kod=(.*)$/);
  if (!match) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  try {
    return decodeURIComponent(match[1] ?? '').slice(0, MAX_TYPED_CODE_LENGTH);
  } catch {
    return null;
  }
}

/**
 * The screen before everything else on the gateway origin. It opens on "Čeka odobrenje": the
 * screen asks the gateway to be approved and shows the number the owner compares
 * (components/WaitingForApproval). Until terminal codes are retired, "Imam kod" still opens
 * "Unesite kod", and a code in the address goes straight there.
 *
 * "Unesite kod": The kitchen screen has
 * no staff login; the code a manager makes in Upravljanje lokalom is what lets it in. The code is
 * 8 letters and digits (so a text field, not a keypad); the older 6-digit code still works. It
 * may arrive in the address as #kod=..., which is submitted at once and removed from the address
 * bar. After a successful pairing the screen hands its address to the cloud start page, once.
 */
export function Pairing() {
  const navigate = useNavigate();
  const { pair, isSubmitting, error, errorKind, retryAfterSeconds, clearError } = usePairingStore();
  const markPaired = useAuthStore((s) => s.markPaired);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const [code, setCode] = useState('');
  const [cardRef, shake] = useShake<HTMLFormElement>();
  // Counts down a 429 so the button re-enables on its own.
  const [waitSeconds, setWaitSeconds] = useState(0);
  // Set while the browser is being sent to the start page, so the "already paired" redirect below
  // does not race that navigation.
  const handingBack = useRef(false);
  const fragmentTaken = useRef(false);
  // The approval screen first, unless the address brought a code with it.
  const [useCode, setUseCode] = useState(() => /^#kod=/.test(window.location.hash));

  useEffect(() => {
    if (errorKind === 'rate-limited' && retryAfterSeconds) setWaitSeconds(retryAfterSeconds);
  }, [errorKind, retryAfterSeconds]);

  useEffect(() => {
    if (waitSeconds <= 0) return;
    const timer = setTimeout(() => setWaitSeconds((prev) => prev - 1), 1000);
    return () => clearTimeout(timer);
  }, [waitSeconds]);

  const isWaiting = waitSeconds > 0;
  const normalized = normalizeCode(code);
  const complete = isWellFormedCode(normalized) || /^[0-9]{6}$/.test(normalized);
  const canSubmit = complete && !isSubmitting && !isWaiting;

  async function submit(value: string) {
    const ok = await pair(value);
    if (!ok) {
      // The code is single-use even when redemption fails validation, and a half-remembered code
      // re-submitted is just another rate-limit slot spent. Clear it so the next attempt is a
      // deliberate re-entry of a fresh code.
      setCode('');
      shake();
      return;
    }
    // Only a pairing through the cloud code has a locator token to hand over. No usable address
    // (a dev host, no start page configured) means there is nowhere to hand it, and the screen
    // simply goes on to its board.
    const handback = buildHandbackUrl(readDeviceCredential()?.locatorToken);
    if (handback) {
      handingBack.current = true;
      goToStartPage(handback);
      return;
    }
    markPaired();
    navigate('/dashboard', { replace: true });
  }

  // The address may carry the code (#kod=...). Taken once: StrictMode runs this effect twice, and
  // the second run must not find (or re-submit) what the first already removed.
  useEffect(() => {
    if (fragmentTaken.current) return;
    fragmentTaken.current = true;
    const fromAddress = takeCodeFromFragment();
    if (!fromAddress) return;
    if (isWellFormedCode(fromAddress)) void submit(fromAddress);
    else setCode(fromAddress);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, on load
  }, []);

  // An already-paired screen has no business here (a bookmarked /login, a second tab).
  if (isAuthenticated && !handingBack.current) return <Navigate to="/dashboard" replace />;

  if (!useCode) return <WaitingForApproval notice={error} onUseCode={() => setUseCode(true)} />;

  return (
    <div className={loginStyles.page}>
      <form
        ref={cardRef}
        className={loginStyles.card}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) void submit(code);
        }}
        noValidate
      >
        <h1 className={loginStyles.title}>Unesite kod</h1>
        <h2 className={loginStyles.subtitle}>
          Kod se nalazi u Upravljanju lokalom, u delu za uređaje.
        </h2>

        <label className={styles.codeLabel} htmlFor="kod">
          Kod
        </label>
        <input
          id="kod"
          className={`${loginStyles.input} ${styles.code}`}
          type="text"
          inputMode="text"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          maxLength={MAX_TYPED_CODE_LENGTH}
          value={code}
          disabled={isSubmitting}
          onChange={(event) => {
            if (error && !isWaiting) clearError();
            setCode(event.target.value.toUpperCase());
          }}
        />

        {error && (
          <p role="alert" className={loginStyles.error}>
            {error}
            {isWaiting && ` (${waitSeconds} s)`}
          </p>
        )}

        <button
          type="submit"
          className={loginStyles.submit}
          disabled={!canSubmit}
          aria-busy={isSubmitting}
        >
          {isSubmitting && <span className={loginStyles.spinner} aria-hidden="true" />}
          {isSubmitting ? 'Povezivanje…' : 'Poveži ekran'}
        </button>

        <p className={styles.hint}>
          Nemate kod?{' '}
          <button
            type="button"
            className={styles.link}
            onClick={() => {
              clearError();
              setUseCode(false);
            }}
          >
            Zatražite odobrenje
          </button>
        </p>
      </form>
    </div>
  );
}
