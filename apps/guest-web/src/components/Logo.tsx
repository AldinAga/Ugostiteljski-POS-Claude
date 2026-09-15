/**
 * App logomark: a rounded badge with a fork/knife glyph plus the wordmark. There is no real
 * tenant brand asset in this repo (no public/ dir, nothing under `logo`) -- this is a designed
 * placeholder, not a guess at one, and every header that uses it takes it from one place so a
 * real uploaded tenant logo can replace the mark later without touching each screen.
 */
export function Logo({
  className,
  wordmark = true,
}: {
  className?: string;
  wordmark?: boolean;
}) {
  return (
    <span className={`logo${className ? ` ${className}` : ''}`}>
      <svg className="logo-mark" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="var(--color-accent-fill)" />
        <path
          d="M11 8v6a2 2 0 0 0 2 2v8M11 8v4M13 8v4"
          stroke="#ffffff"
          strokeWidth="1.6"
          strokeLinecap="round"
          fill="none"
        />
        <path
          d="M21 8c-1.4 0-2.3 1.7-2.3 4.2 0 1.9 1 2.9 1.8 3.3V24"
          stroke="#ffffff"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
      {wordmark && <span className="logo-wordmark">Ugostiteljski POS</span>}
    </span>
  );
}
