import Link from 'next/link';
import type { ReactNode } from 'react';
import { licenceErrorText } from '@/lib/licenceError';

/**
 * Shows the licence message when a read was refused with 402; any other error renders `children`
 * (the screen's own error text), so an unknown failure never turns into "no data".
 */
export function QueryErrorNotice({
  error,
  children,
  className = 'py-6 text-center',
}: {
  error: unknown;
  children: ReactNode;
  className?: string;
}) {
  const text = licenceErrorText(error, null);
  if (text === null) return <>{children}</>;
  return (
    <p role="alert" className={`${className} text-red-700 dark:text-red-400`}>
      {text}{' '}
      <Link href="/pretplata" className="font-medium underline focus-visible:outline-2">
        Licenca
      </Link>
    </p>
  );
}
