'use client';

import { useEffect } from 'react';
import { reportCrash } from '@/lib/report-crash';

/**
 * Root error boundary — the App Router convention for the one case `error.tsx`
 * structurally cannot catch.
 *
 * `app/error.tsx` is rendered INSIDE the root layout, so it only handles errors
 * thrown below that layout. A throw in `app/layout.tsx` itself (or in the root
 * `Providers` tree it mounts — which is where the React Query client and the
 * auth store live, i.e. the code most likely to explode on a bad token or a
 * failed hydration) blows past `error.tsx` entirely and, with no
 * `global-error.tsx`, leaves the operator on a genuinely blank white page.
 * That was the real hole in this app: it had a route-segment boundary but no
 * root one.
 *
 * Next.js replaces the whole document when this renders, which is why this
 * file must emit its own <html> and <body> — the root layout is exactly what
 * failed, so it cannot be reused. It also means no global CSS is guaranteed to
 * have loaded, hence inline styles rather than Tailwind classes: a fallback
 * that depends on the stylesheet is a fallback that renders unstyled precisely
 * when things are worst.
 *
 * global-error.tsx is only active in production builds; in dev Next shows its
 * error overlay instead. That is Next's behaviour, not a bug here.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportCrash(error);
  }, [error]);

  return (
    <html lang="hr">
      <body
        style={{
          margin: 0,
          fontFamily: 'system-ui, sans-serif',
          background: '#f6f4ef',
          color: '#16171a',
        }}
      >
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '2rem',
          }}
        >
          <div
            style={{
              maxWidth: '28rem',
              width: '100%',
              background: '#fff',
              borderRadius: '1rem',
              boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1)',
              padding: '2rem',
              textAlign: 'center',
            }}
          >
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#c83434', marginTop: 0 }}>
              Greška
            </h1>
            <p style={{ color: '#5d636b', lineHeight: 1.6 }}>
              Aplikacija se nije mogla učitati. Molimo pokušajte ponovo.
            </p>
            {/*
              The digest is the ONLY identifier worth putting in front of the
              operator: Next computes it server-side and logs the full stack
              against it, so support can find the crash from this string alone
              without the browser ever shipping the stack to the screen.
            */}
            {error.digest && (
              <p style={{ fontSize: '0.75rem', color: '#6b7079' }}>
                Kod greške: <code>{error.digest}</code>
              </p>
            )}
            <button
              onClick={reset}
              style={{
                marginTop: '1rem',
                padding: '0.5rem 1rem',
                background: '#f5a524',
                color: '#1a1205',
                fontWeight: 600,
                border: 'none',
                borderRadius: '0.375rem',
                cursor: 'pointer',
                fontSize: '1rem',
              }}
            >
              Pokušaj ponovo
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
