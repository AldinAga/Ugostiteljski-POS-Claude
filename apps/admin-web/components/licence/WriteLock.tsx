'use client';

import type { ReactNode } from 'react';
import { useLicenceRefusalText } from '@/hooks/useLicenceLocked';

/**
 * Disables every control inside it while the licence refuses changes. Wrap only the part that
 * changes data: a disabled fieldset also disables filters, tabs and date pickers, which still have
 * to work after a real expiry because reading stays open. `contents` keeps the layout unchanged.
 * Pair it with one WriteLockNotice per page so the reason is on screen before any click.
 */
export function WriteLock({
  children,
  active = true,
}: {
  children: ReactNode;
  /** false keeps the group usable, e.g. a button that currently only closes a form. */
  active?: boolean;
}) {
  const reason = useLicenceRefusalText();
  return (
    <fieldset disabled={active && reason !== null} className="contents">
      {children}
    </fieldset>
  );
}

/** Why changes are off, in the sentence a refused write would carry; nothing while unlocked. */
export function WriteLockNotice() {
  const reason = useLicenceRefusalText();
  if (reason === null) return null;
  return (
    <p
      data-testid="write-lock-notice"
      role="status"
      className="mb-4 text-sm text-amber-800 dark:text-amber-300"
    >
      {reason}
    </p>
  );
}
