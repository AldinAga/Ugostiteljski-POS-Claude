'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useLicenceLocked } from '@/hooks/useLicenceLocked';
import { useModalFocus } from '@/hooks/useModalFocus';

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  /** Destruktivna radnja dobija crveno dugme. */
  danger?: boolean;
}

interface ConfirmDialogProps extends ConfirmOptions {
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Zamena za window.confirm: isti modal obrazac kao ReceivePurchaseOrderDialog, ali za pitanje
 * da/ne. Fokus ide na "Odustani" (bezbedniji izbor), Escape odustaje, fokus se vraća na dugme
 * koje je dijalog otvorilo.
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const licenceLocked = useLicenceLocked();
  // Focus starts on "Odustani" (safer choice), is trapped inside, Escape cancels, opener regains focus.
  useModalFocus(panelRef, onCancel, cancelRef);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        className="admin-card w-full max-w-md p-5"
      >
        <h2 id="confirm-title" className="text-lg font-bold admin-heading">
          {title}
        </h2>
        <p id="confirm-message" className="mt-2 text-sm text-gray-700 dark:text-gray-300">
          {message}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="min-h-11 rounded-lg border border-gray-300 px-4 text-sm dark:border-gray-600"
          >
            Odustani
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={licenceLocked}
            aria-disabled={licenceLocked}
            className={
              danger
                ? 'min-h-11 rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50'
                : 'btn-primary min-h-11 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-50'
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * `const { ask, dialog } = useConfirm();` pa `if (!(await ask({...}))) return;` i `{dialog}` u JSX-u.
 */
export function useConfirm(): {
  ask: (options: ConfirmOptions) => Promise<boolean>;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<{
    options: ConfirmOptions;
    resolve: (answer: boolean) => void;
  } | null>(null);

  const ask = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => setPending({ options, resolve })),
    []
  );

  const settle = useCallback(
    (answer: boolean) => {
      pending?.resolve(answer);
      setPending(null);
    },
    [pending]
  );

  const dialog = pending ? (
    <ConfirmDialog
      {...pending.options}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  ) : null;

  return { ask, dialog };
}
