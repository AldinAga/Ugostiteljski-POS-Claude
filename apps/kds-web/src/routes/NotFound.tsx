import { Link } from 'react-router-dom';

export function NotFound() {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        background: 'var(--color-bg-primary)',
        color: 'var(--color-text-primary)',
        padding: '2rem',
      }}
    >
      <h1 style={{ fontSize: 'var(--font-size-3xl)', marginBottom: 'var(--spacing-lg)' }}>404</h1>
      <p
        style={{
          fontSize: 'var(--font-size-xl)',
          marginBottom: 'var(--spacing-2xl)',
          textAlign: 'center',
        }}
      >
        Stranica nije pronađena
      </p>
      <Link
        to="/dashboard"
        style={{
          padding: 'var(--spacing-md) var(--spacing-xl)',
          fontSize: 'var(--font-size-lg)',
          background: 'var(--color-accent-fill)',
          color: 'var(--color-on-accent)',
          textDecoration: 'none',
          borderRadius: '0.75rem',
          fontWeight: 600,
        }}
      >
        Natrag na nadzornu ploču
      </Link>
    </div>
  );
}
