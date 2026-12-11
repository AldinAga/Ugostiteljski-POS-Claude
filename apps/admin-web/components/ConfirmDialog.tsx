'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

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
  // Roditelj prosleđuje novu funkciju pri svakom renderu; efekat sme da se izvrši samo jednom,
  // inače bi se fokus vraćao na "Odustani" i gubio dugme koje je otvorilo dijalog.
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancelRef.current();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus?.();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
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
            className="min-h-[40px] rounded-lg border border-gray-300 px-4 text-sm dark:border-gray-600"
          >
            Odustani
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={
              danger
                ? 'min-h-[40px] rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700'
                : 'btn-primary min-h-[40px] px-4 text-sm'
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
