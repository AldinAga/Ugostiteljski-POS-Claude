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
import { isChimeEnabled, isChimeSuspended, resumeChime, setChimeEnabled } from '@/utils/chime';
import { staffLocale, staffText } from '@/utils/staffText';
import { TouchButton } from './TouchButton';

interface GuestRequestsPanelProps {
  /** Only this table's requests (opened from a table badge), or every open one when null. */
  tableId: string | null;
  onClose: () => void;
}

/** The confirm step for „Preuzeto“, then „Gotovo“: one button per request, oldest first. */
export function GuestRequestsPanel({ tableId, onClose }: GuestRequestsPanelProps) {
  const open = useGuestRequestsStore((s) => s.open);
  const taken = useGuestRequestsStore((s) => s.taken);
  const live = useGuestRequestsStore((s) => s.live);
  const closeUnavailable = useGuestRequestsStore((s) => s.closeUnavailable);
  const acknowledge = useGuestRequestsStore((s) => s.acknowledge);
  const closeRequest = useGuestRequestsStore((s) => s.close);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const [soundOn, setSoundOn] = useState(isChimeEnabled);
  const [suspended, setSuspended] = useState(isChimeSuspended);

  // While the panel is open its own „Preuzeto“ buttons are the way to act, so the
  // guest-request toasts are hidden rather than floating above the backdrop as duplicates.
  useEffect(() => {
    const { suppressKeyPrefix } = useNotificationStore.getState();
    return suppressKeyPrefix(GUEST_REQUEST_TOAST_PREFIX);
  }, []);

  // The context has no cheap change event on every browser; a light poll is enough here.
  useEffect(() => {
    const timer = setInterval(() => setSuspended(isChimeSuspended()), 1000);
    return () => clearInterval(timer);
  }, []);

  const matches = (r: { tableId: string }) => tableId === null || r.tableId === tableId;
  const openList = openRequestsSorted(open).filter(matches);
  const takenList = closeUnavailable ? [] : openRequestsSorted(taken).filter(matches);
  const rows = [
    ...openList.map((r) => ({ r, isTaken: false })),
    ...takenList.map((r) => ({ r, isTaken: true })),
  ];

  // Nothing left to confirm or finish (taken and closed here or on another till).
  useEffect(() => {
    if (rows.length === 0) onClose();
  }, [rows.length, onClose]);

  async function act(id: string, isTaken: boolean) {
    setBusyId(id);
    setFailedId(null);
    if (isTaken) {
      if ((await closeRequest(id)) === 'failed') setFailedId(id);
    } else {
      const result = await acknowledge(id);
      if (result === 'failed') setFailedId(id);
      else retractGuestRequest(id);
    }
    setBusyId(null);
  }

  const timeFormat = new Intl.DateTimeFormat(staffLocale(), { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-card guest-requests-panel"
        role="dialog"
        aria-modal="true"
        aria-label={staffText('panelTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="guest-requests-panel-title">{staffText('panelTitle')}</h2>
        <p className="guest-requests-connection" role="status">
          {live ? staffText('live') : staffText('polling')}
        </p>
        <label className="guest-requests-sound">
          <input
            type="checkbox"
            checked={soundOn}
            onChange={(e) => {
              setChimeEnabled(e.target.checked);
              setSoundOn(e.target.checked);
            }}
          />{' '}
          {staffText('soundLabel')}: {soundOn ? staffText('soundOn') : staffText('soundOff')}
        </label>
        {soundOn && suspended && (
          <button
            type="button"
            className="guest-requests-sound-bar"
            onClick={() => {
              resumeChime();
              setSuspended(isChimeSuspended());
            }}
          >
            {staffText('tapForSound')}
          </button>
        )}
        <ul className="guest-requests-list">
          {rows.map(({ r, isTaken }) => (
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
                    {staffText('failed')}
                  </span>
                )}
              </span>
              <TouchButton
                variant="success"
                size="md"
                disabled={busyId === r.id}
                onClick={() => void act(r.id, isTaken)}
              >
                {isTaken ? staffText('done') : staffText('taken')}
              </TouchButton>
            </li>
          ))}
        </ul>
        <TouchButton variant="secondary" size="md" onClick={onClose}>
          {staffText('close')}
        </TouchButton>
      </div>
    </div>
  );
}
