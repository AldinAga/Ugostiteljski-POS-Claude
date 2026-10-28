import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { Logo, NumericKeypad, TouchButton } from '@/components';
import { usePairingStore } from '@/stores';
import { useShake } from '@/hooks/useShake';
import { config } from '@/utils/config';
import { servedByGateway } from '@/utils/gatewayMode';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { buildHandbackUrl, goToStartPage } from '@/utils/startPage';
import { WaitingForApproval } from '@/features/pairing/WaitingForApproval';
import { isHandingBackAfterApproval } from '@/features/pairing/useApprovalRequest';

// Where an operator mints the code this screen asks for (site-gateway's /admin page).
const PAIRING_ADMIN_URL = `${config.gateway.baseUrl.replace(/\/+$/, '')}/admin`;

/**
 * Terminal pairing — the screen BEFORE the front door.
 *
 * pos-web cannot function unpaired: orders, payments, printing and fiscalization all go through
 * the Site Gateway, and every gateway route is now behind a default-deny device-auth hook. So
 * this screen is blocking by design (see PairingGuard in App.tsx) rather than a settings page
 * someone might never visit.
 *
 * Two shapes, by build:
 *  - Gateway origin (served at /kasa/): "Čeka odobrenje". The till asks the gateway to be
 *    approved and shows the number the owner compares (features/pairing). Until terminal codes
 *    are retired, "Imam kod" still opens "Unesite kod", and a code in the address goes
 *    straight there. That code is the 8-character one the cloud issues (letters and digits),
 *    so it is a text field, not a keypad. It may arrive in the
 *    address as #kod=..., which is submitted at once and removed from the address bar. After a
 *    successful pairing the till hands its address to the cloud start page, once.
 *  - Otherwise: the exact 6 digits the gateway minted (schema `^[0-9]{6}$`), entered on the
 *    keypad. Submit stays disabled until all six are in, which makes a short code impossible to
 *    send and therefore impossible to waste a rate-limit slot on.
 */

const LEGACY_CODE_LENGTH = 6;
const MAX_TYPED_CODE_LENGTH = 16;

/** Reads `#kod=<code>` from the address and takes it out, so it is not left in history. */
function takeCodeFromFragment(): string | null {
  const match = window.location.hash.match(/^#kod=(.*)$/);
  if (!match) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  try {
    return decodeURIComponent(match[1]).slice(0, MAX_TYPED_CODE_LENGTH);
  } catch {
    return null;
  }
}

export function PairingPage() {
  const navigate = useNavigate();
  const { pair, isPaired, isSubmitting, error, errorKind, retryAfterSeconds, clearError } =
    usePairingStore();
  const gatewayOrigin = servedByGateway();
  const [code, setCode] = useState('');
  const [cardRef, shake] = useShake<HTMLDivElement>();
  // Counts down a 429 so the button re-enables on its own. A cashier must never be left
  // guessing whether the terminal is broken or just waiting.
  const [waitSeconds, setWaitSeconds] = useState(0);
  // Set while the browser is being sent to the start page, so the "already paired" redirect below
  // does not race that navigation.
  const handingBack = useRef(false);
  const fragmentTaken = useRef(false);
  // Gateway origin: the approval screen first, unless the address brought a code with it.
  const [useCode, setUseCode] = useState(() => /^#kod=/.test(window.location.hash));

  useEffect(() => {
    if (errorKind === 'rate-limited' && retryAfterSeconds) {
      setWaitSeconds(retryAfterSeconds);
    }
  }, [errorKind, retryAfterSeconds]);

  useEffect(() => {
    if (waitSeconds <= 0) return;
    const timer = setTimeout(() => setWaitSeconds((prev) => prev - 1), 1000);
    return () => clearTimeout(timer);
  }, [waitSeconds]);

  // An already-paired terminal has no business here (e.g. a bookmarked /pairing, or a second tab
  // that paired first). Redirect rather than offering to burn a fresh code.
  useEffect(() => {
    if (isPaired && !handingBack.current && !isHandingBackAfterApproval())
      navigate('/', { replace: true });
  }, [isPaired, navigate]);

  const isWaiting = waitSeconds > 0;
  const normalized = normalizeCode(code);
  const complete = gatewayOrigin
    ? isWellFormedCode(code) || /^[0-9]{6}$/.test(normalized)
    : code.length === LEGACY_CODE_LENGTH;
  const canSubmit = complete && !isSubmitting && !isWaiting;

  async function submit(value: string) {
    const ok = await pair(value);
    if (ok) {
      // Only a pairing through the cloud code has a locator token to hand over; the start page
      // then knows this gateway. No usable address (a dev host, no start page configured) means
      // there is nowhere to hand it, and the till simply goes on to its own login.
      const handback = gatewayOrigin
        ? buildHandbackUrl(readDeviceCredential()?.locatorToken)
        : null;
      if (handback) {
        handingBack.current = true;
        goToStartPage(handback);
        return;
      }
      navigate('/', { replace: true });
    } else {
      // The code is single-use on the gateway even when redemption fails validation, and a
      // half-remembered code re-submitted is just another rate-limit slot spent. Clear it so the
      // next attempt is a deliberate re-entry of a freshly issued code.
      setCode('');
      shake();
    }
  }

  // The address may carry the code (#kod=...). Taken once: StrictMode runs this effect twice, and
  // the second run must not find (or re-submit) what the first already removed.
  useEffect(() => {
    if (!gatewayOrigin || fragmentTaken.current) return;
    fragmentTaken.current = true;
    const fromAddress = takeCodeFromFragment();
    if (!fromAddress) return;
    if (isWellFormedCode(fromAddress)) {
      void submit(fromAddress);
    } else {
      setCode(fromAddress);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, on load
  }, []);

  function handleDigit(digit: string) {
    if (error && !isWaiting) clearError();
    setCode((prev) => (prev.length < LEGACY_CODE_LENGTH ? prev + digit : prev));
  }

  function handleSubmit() {
    if (!canSubmit) return;
    void submit(code);
  }

  if (gatewayOrigin && !useCode) {
    // Paired (just approved, or a bookmarked /pairing): the redirect above is on its way, and the
    // approval screen must not mount, or it would ask the gateway for a request nobody needs.
    if (isPaired) return <div className="login-page" />;
    return <WaitingForApproval notice={error} onUseCode={() => setUseCode(true)} />;
  }

  return (
    <div className="login-page">
      <div ref={cardRef} className="login-card">
        <Logo className="login-logo" wordmark={false} />
        {gatewayOrigin ? (
          <>
            <h1 className="gradient-heading">Unesite kod</h1>
            <p>Kod se nalazi u Upravljanju lokalom, u delu za uređaje.</p>
          </>
        ) : (
          <>
            <h1 className="gradient-heading">Povezivanje terminala</h1>
            <p>Unesite šestocifreni kod sa Gateway uređaja</p>
          </>
        )}

        {gatewayOrigin ? (
          <form
            className="pin-fields"
            onSubmit={(event) => {
              event.preventDefault();
              handleSubmit();
            }}
            noValidate
          >
            <label className="pin-field pin-field--active pin-field--code" htmlFor="kod">
              <span className="pin-field-label">Kod</span>
              <input
                id="kod"
                className="pin-field-value pairing-code-input"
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
            </label>
          </form>
        ) : (
          <div className="pin-fields">
            <div className="pin-field pin-field--active pin-field--code">
              <span className="pin-field-label">Kod za povezivanje</span>
              <span className="pin-field-value">
                {code.padEnd(LEGACY_CODE_LENGTH, '·').split('').join(' ')}
              </span>
            </div>
          </div>
        )}

        {error && (
          <div className="form-error" role="alert">
            {error}
            {isWaiting && ` (${waitSeconds} s)`}
          </div>
        )}

        {!gatewayOrigin && (
          <NumericKeypad
            onDigit={handleDigit}
            onBackspace={() => setCode((prev) => prev.slice(0, -1))}
            onClear={() => setCode('')}
            disabled={isSubmitting}
          />
        )}

        <TouchButton
          variant="primary"
          size="xl"
          fullWidth
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="login-submit"
        >
          {isSubmitting && <span className="btn-spinner" aria-hidden="true" />}
          {isSubmitting ? 'Povezivanje…' : 'Poveži terminal'}
        </TouchButton>

        {gatewayOrigin ? (
          <p className="pairing-hint">
            Nemate kod?{' '}
            <button
              type="button"
              className="approval-link"
              onClick={() => {
                clearError();
                setUseCode(false);
              }}
            >
              Zatražite odobrenje
            </button>
          </p>
        ) : (
          <p className="pairing-hint">
            Nemate kod? Napravite ga na stranici „Povezivanje uređaja“:{' '}
            <a href={PAIRING_ADMIN_URL} target="_blank" rel="noreferrer">
              {PAIRING_ADMIN_URL.replace(/^https?:\/\//, '')}
            </a>
          </p>
        )}
      </div>
    </div>
  );
}
