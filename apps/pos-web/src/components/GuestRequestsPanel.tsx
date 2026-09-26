import { useEffect, useState } from 'react';
import { useNotificationStore } from '@/stores/notifications';
import { GuestRequestIcon } from './GuestRequestIcon';
import {
  GUEST_REQUEST_TOAST_PREFIX,
  guestRequestMessage,
  openRequestsSorted,
  retractGuestRequest,
  useGuestRequestsStore,
} from '@/stores/guestRequests';
import { TouchButton } from './TouchButton';

const timeFormat = new Intl.DateTimeFormat('sr-Latn-RS', { hour: '2-digit', minute: '2-digit' });

interface GuestRequestsPanelProps {
  /** Only this table's requests (opened from a table badge), or every open one when null. */
  tableId: string | null;
  onClose: () => void;
}

/** The confirm step for „Preuzeto“: one button per open request, oldest first. */
export function GuestRequestsPanel({ tableId, onClose }: GuestRequestsPanelProps) {
  const open = useGuestRequestsStore((s) => s.open);
  const acknowledge = useGuestRequestsStore((s) => s.acknowledge);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  // While the panel is open its own „Preuzeto“ buttons are the way to act, so the
  // guest-request toasts are hidden rather than floating above the backdrop as duplicates.
  useEffect(() => {
    const { suppressKeyPrefix } = useNotificationStore.getState();
    return suppressKeyPrefix(GUEST_REQUEST_TOAST_PREFIX);
  }, []);

  const list = openRequestsSorted(open).filter((r) => tableId === null || r.tableId === tableId);

  // Taken everywhere (here or on another till): nothing left to confirm.
  useEffect(() => {
    if (list.length === 0) onClose();
  }, [list.length, onClose]);

  async function take(id: string) {
    setBusyId(id);
    setFailedId(null);
    const result = await acknowledge(id);
    if (result === 'failed') setFailedId(id);
    else retractGuestRequest(id);
    setBusyId(null);
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-card guest-requests-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Zahtevi gostiju"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="guest-requests-panel-title">Zahtevi gostiju</h2>
        <ul className="guest-requests-list">
          {list.map((r) => (
            <li key={r.id} className="guest-requests-item">
              <span className="guest-requests-item-icon" aria-hidden="true">
                <GuestRequestIcon type={r.type} size={24} />
              </span>
              <span className="guest-requests-item-text">
                {guestRequestMessage(r)}
                <span className="guest-requests-item-time">
                  {timeFormat.format(new Date(r.createdAt))}
                </span>
                {failedId === r.id && (
                  <span className="guest-requests-item-error" role="alert">
                    Nije uspelo — pokušajte ponovo
                  </span>
                )}
              </span>
              <TouchButton
                variant="success"
                size="md"
                disabled={busyId === r.id}
                onClick={() => void take(r.id)}
              >
                Preuzeto
              </TouchButton>
            </li>
          ))}
        </ul>
        <TouchButton variant="secondary" size="md" onClick={onClose}>
          Zatvori
        </TouchButton>
      </div>
    </div>
  );
}
