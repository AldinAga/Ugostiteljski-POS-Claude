import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '@/i18n';
import {
  buttonLabel,
  hasLiveRequest,
  phaseOf,
  useGuestRequestStore,
  type ButtonPhase,
  type GuestRequestType,
} from '@/stores/guestRequests';

const TYPES: GuestRequestType[] = ['call_waiter', 'request_bill'];

/**
 * Every state keeps a leading line icon (same 24px / 2px-stroke family as CategoryIcon),
 * so the two buttons stay symmetric: the request's own icon while idle or sending, a check
 * once sent, a walking figure once staff has taken it.
 */
function RequestIcon({ type, phase }: { type: GuestRequestType; phase: ButtonPhase }) {
  let paths;
  if (phase === 'open') {
    paths = <path d="M20 6 9 17l-5-5" />;
  } else if (phase === 'acknowledged') {
    paths = (
      <>
        <circle cx="13" cy="4" r="2" />
        <path d="M7 21l3-4 2.5 1L13 13" />
        <path d="M16 21l-2-4-1-4 1-4" />
        <path d="M6 12l3-3 5 0 3 4 3 1" />
      </>
    );
  } else if (type === 'call_waiter') {
    paths = (
      <>
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </>
    );
  } else {
    paths = (
      <>
        <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z" />
        <path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8" />
        <path d="M12 17.5v-11" />
      </>
    );
  }
  return (
    <svg
      className="guest-request-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths}
    </svg>
  );
}
const POLL_MS = 10_000;

/** Re-renders once a second while `active`, so the cooldown countdown stays current. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return active ? now : Date.now();
}

/**
 * Sticky footer with the two guest-request buttons. Guests have no WebSocket, so
 * status comes from polling, and only while a request is open, which is the
 * only time the answer can change without the guest doing anything.
 */
export function GuestRequestBar() {
  const { t } = useT();
  const state = useGuestRequestStore();
  const anyOpen = hasLiveRequest(state);
  const now = useNow(Object.values(state.cooldownUntil).some((u) => (u ?? 0) > Date.now()));
  const barRef = useRef<HTMLDivElement>(null);

  // Publish the bar's real height (error line and bottom inset included) so the page padding,
  // the cart pill and the "powered by" chip reserve exactly that much and never sit under it.
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const root = document.documentElement;
    const publish = () =>
      root.style.setProperty('--guest-request-bar-h', `${bar.getBoundingClientRect().height}px`);
    publish();
    root.classList.add('has-guest-request-bar');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      root.classList.remove('has-guest-request-bar');
      root.style.removeProperty('--guest-request-bar-h');
    };
  }, []);

  useEffect(() => {
    void useGuestRequestStore.getState().refresh();
  }, []);

  useEffect(() => {
    if (!anyOpen) return;
    const timer = setInterval(() => void useGuestRequestStore.getState().refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyOpen]);

  return (
    <div ref={barRef} className="guest-request-bar" role="group" aria-label={t('request.group')}>
      {TYPES.map((type) => {
        const phase = phaseOf(state, type);
        const wait = Math.ceil(((state.cooldownUntil[type] ?? 0) - now) / 1000);
        const errorKey = state.errorKeys[type];
        const error =
          wait > 0
            ? t('request.cooldown', { seconds: wait })
            : errorKey
              ? t(errorKey)
              : state.errors[type];
        return (
          <div key={type} className="guest-request-slot">
            <button
              type="button"
              className={`guest-request-button guest-request-button--${phase}`}
              disabled={phase === 'sending' || phase === 'open' || wait > 0}
              aria-busy={phase === 'sending'}
              onClick={() => void state.send(type)}
              aria-live="polite"
            >
              <RequestIcon type={type} phase={phase} />
              <span>{buttonLabel(type, phase)}</span>
            </button>
            {error && (
              // The countdown changes every second; under role="alert" a screen reader would
              // re-announce it each tick, so only real errors are alerts.
              <p className="guest-request-error" role={wait > 0 ? undefined : 'alert'}>
                {error}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
