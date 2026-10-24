'use client';

import { useEffect, useRef } from 'react';

// Cloudflare Turnstile bot-check widget for the login form.
//
// Public config comes from GET /platform/turnstile (proxied 1:1 through
// admin-web's /api/backend rewrite, no prefix added). When the server hasn't
// configured Turnstile (`enabled: false`, the default state), this component
// renders nothing and `onToken` is simply never called — the login form's
// `turnstileToken` field then stays `undefined` and is omitted from the
// request body, exactly matching the "not enabled" contract on the server.
//
// No separate `enabled` state is threaded back to the parent: the parent
// only needs to know the token, and "no token yet because disabled" and "no
// token yet because not solved" both mean the same thing to it (don't
// require one, but send it if present).

declare global {
  interface Window {
    turnstile?: {
      render: (
        _container: HTMLElement,
        _options: {
          sitekey: string;
          callback: (_token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
        }
      ) => string;
      remove: (_widgetId: string) => void;
    };
  }
}

interface TurnstileConfig {
  enabled: boolean;
  siteKey: string | null;
}

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js';

function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();

  const existing = document.querySelector<HTMLScriptElement>(
    `script[src="${TURNSTILE_SCRIPT_SRC}"]`
  );
  if (existing) {
    return new Promise((resolve) => {
      if (window.turnstile) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
    });
  }

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error('Turnstile script failed to load')), {
      once: true,
    });
    document.head.appendChild(script);
  });
}

export interface TurnstileWidgetProps {
  /** Called with the solved token, or `null` when it expires / resets. */
  onToken: (_token: string | null) => void;
  /** Told once whether the server has Turnstile switched on (false also when the check fails). */
  onEnabled?: (_enabled: boolean) => void;
}

export default function TurnstileWidget({ onToken, onEnabled }: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function setup() {
      let config: TurnstileConfig;
      try {
        const res = await fetch('/api/backend/platform/turnstile', { credentials: 'include' });
        if (!res.ok) return;
        config = await res.json();
      } catch {
        return;
      }
      if (cancelled) return;
      onEnabled?.(Boolean(config.enabled && config.siteKey));
      if (!config.enabled || !config.siteKey) return;

      try {
        await loadTurnstileScript();
      } catch {
        return;
      }
      if (cancelled || !containerRef.current || !window.turnstile) return;

      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: config.siteKey,
        callback: (token: string) => onToken(token),
        'expired-callback': () => onToken(null),
        'error-callback': () => onToken(null),
      });
    }

    void setup();

    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div ref={containerRef} className="flex justify-center" />;
}
