import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { apiClient } from '@/api/client';
import { config } from '@/utils/config';
import { extractErrorMessage } from '@/utils/errors';
import { DialogShell } from '@/features/fiscal/DialogShell';
import { TouchButton } from './TouchButton';

interface TableQrModalProps {
  tableId: string;
  tableLabel: string;
  onClose: () => void;
}

interface QrTokenResponse {
  token: string;
}

/**
 * Fetches the table's signed, non-expiring QR token (GET /tables/:id/qr-token) and renders it
 * as a scannable code pointing at guest-web's redeem route -- the same token a printed table
 * tent card would encode. Generated client-side (qrcode -> data URL) rather than server-side:
 * cloud-api only ever hands back the raw token string, never an image, so it can't leak into
 * server logs or an intermediary as a rendered code.
 */
export function TableQrModal({ tableId, tableLabel, onClose }: TableQrModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [guestUrl, setGuestUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);

    apiClient
      .get<QrTokenResponse>(`/tables/${tableId}/qr-token`)
      .then(({ token }) => {
        if (cancelled) return;
        const url = `${config.guest.baseUrl}/t/${token}`;
        return QRCode.toDataURL(url, { width: 480, margin: 1 }).then((dataUrl) => {
          if (cancelled) return;
          setGuestUrl(url);
          setQrDataUrl(dataUrl);
          setIsLoading(false);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(extractErrorMessage(err, 'Neuspešno učitavanje QR koda.'));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [tableId]);

  function handlePrint() {
    window.print();
  }

  return (
    <DialogShell label={`QR kod: ${tableLabel}`} onEscape={onClose}>
      <div className="modal-card qr-modal">
        <div className="qr-modal-screen-only">
          <h2 className="modal-title">{tableLabel}</h2>
          <p className="modal-subtitle">QR kod za samostalno naručivanje</p>
        </div>

        {isLoading && <div className="pos-loading">Generisanje QR koda…</div>}

        {error && (
          <div className="banner banner--error" role="alert">
            {error}
          </div>
        )}

        {qrDataUrl && (
          <div className="qr-print-area">
            <img src={qrDataUrl} alt={`QR kod za ${tableLabel}`} className="qr-modal-image" />
            <p className="qr-modal-table-label">{tableLabel}</p>
            <p className="qr-modal-hint">Skenirajte za naručivanje</p>
          </div>
        )}

        {guestUrl && <p className="qr-modal-url qr-modal-screen-only">{guestUrl}</p>}

        <div className="modal-actions qr-modal-screen-only">
          <TouchButton variant="secondary" size="lg" onClick={onClose}>
            Zatvori
          </TouchButton>
          <TouchButton variant="primary" size="lg" onClick={handlePrint} disabled={!qrDataUrl}>
            Odštampaj
          </TouchButton>
        </div>
      </div>
    </DialogShell>
  );
}
