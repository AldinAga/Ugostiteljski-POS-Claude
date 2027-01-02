import { useCallback, useEffect, useRef, useState } from 'react';
import { gatewayClient } from '@/api/gatewayClient';
import { useAuthStore } from '@/stores';
import { TouchButton } from './TouchButton';

interface AddDeviceDialogProps {
  onClose: () => void;
}

/** One entry of GET /api/pairing/requests (site-gateway api/routes.ts). */
interface WaitingDevice {
  id: string;
  deviceType: 'pos' | 'kds';
  suggestedName: string;
  verificationCode: string;
  expiresAt: string;
}

interface RowState {
  name: string;
  working: boolean;
  failure: string | null;
  approved: boolean;
}

const KIND_LABEL: Record<WaitingDevice['deviceType'], string> = {
  pos: 'Kasa',
  kds: 'Kuhinjski ekran',
};

const LOAD_FAILED_MESSAGE =
  'Uređaji koji čekaju nisu učitani. Proverite vezu sa lokalnim uređajem i pokušajte ponovo.';
const APPROVE_FAILED_MESSAGE =
  'Uređaj nije odobren. Proverite vezu sa lokalnim uređajem i pokušajte ponovo.';

/**
 * The gateway's own Serbian reason when it refused (internet is up, no manager logged in, the
 * device stopped waiting), so the person is told the truth instead of "check the connection". A
 * message that names an admin is not shown: the product has no such role for staff.
 */
function refusalMessage(error: unknown): string | null {
  const response = (
    error as
      | {
          response?: {
            status?: number;
            data?: { error?: { message?: unknown }; message?: unknown };
          };
        }
      | undefined
  )?.response;
  const message =
    response?.data?.error?.message ??
    (response?.status === 423 ? response.data?.message : undefined);
  return typeof message === 'string' && message && !/admin/i.test(message) ? message : null;
}

/** "482913" -> "482 913": read aloud and compared against the new device's screen. */
function spacedCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/** The permission that lets a person manage the venue's devices (the same one the back office uses). */
export const ADD_DEVICE_PERMISSION = 'settings.manage';

/** Whether the cached session may add a device. A missing permission list allows nothing. */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper, imported by tests and sibling modules
export function canAddDevice(permissions: readonly string[] | undefined): boolean {
  return permissions?.includes(ADD_DEVICE_PERMISSION) ?? false;
}

/**
 * Approves a new till or kitchen screen from a till that is already paired, while the internet is
 * down. The new device asked the gateway to be approved and shows a 6-digit number; this lists the
 * waiting devices with theirs, and the manager approves the one whose number matches. The gateway
 * stores the terminal the offline way and the cloud learns of it on a later heartbeat. With the
 * internet up the gateway refuses and sends the manager to Upravljanje lokalom, where the owner
 * approves it directly in the cloud.
 *
 * The permission check only hides the dialog from people who would be refused anyway: the gateway
 * itself requires a till and a manager's employee assertion for both calls.
 */
export function AddDeviceDialog({ onClose }: AddDeviceDialogProps) {
  const permissions = useAuthStore((state) => state.user?.permissions);
  const allowed = canAddDevice(permissions);
  const [devices, setDevices] = useState<WaitingDevice[] | null>(null);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setIsLoading(true);
    setLoadFailure(null);
    try {
      const list = await gatewayClient.get<WaitingDevice[]>('/api/pairing/requests');
      if (!mounted.current) return;
      if (!Array.isArray(list)) {
        setLoadFailure(LOAD_FAILED_MESSAGE);
        return;
      }
      setDevices(list);
      // A name being typed survives a refresh; a device seen for the first time starts with the
      // gateway's suggestion.
      setRows((previous) =>
        Object.fromEntries(
          list.map((device) => [
            device.id,
            previous[device.id] ?? {
              name: device.suggestedName,
              working: false,
              failure: null,
              approved: false,
            },
          ])
        )
      );
    } catch (err) {
      if (mounted.current) setLoadFailure(refusalMessage(err) ?? LOAD_FAILED_MESSAGE);
    } finally {
      if (mounted.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  if (!allowed) return null;

  function updateRow(id: string, patch: Partial<RowState>) {
    setRows((previous) => {
      const current = previous[id];
      return current ? { ...previous, [id]: { ...current, ...patch } } : previous;
    });
  }

  async function approve(device: WaitingDevice) {
    const row = rows[device.id];
    if (!row || row.working) return;
    updateRow(device.id, { working: true, failure: null });
    try {
      await gatewayClient.post(`/api/pairing/requests/${device.id}/approve-local`, {
        name: row.name.trim(),
      });
      if (mounted.current) updateRow(device.id, { working: false, approved: true });
    } catch (err) {
      if (mounted.current) {
        updateRow(device.id, {
          working: false,
          failure: refusalMessage(err) ?? APPROVE_FAILED_MESSAGE,
        });
      }
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="waiting-devices-title"
    >
      <div className="modal-card waiting-devices-dialog">
        <h2 className="modal-title" id="waiting-devices-title">
          Uređaji koji čekaju
        </h2>
        <p className="modal-subtitle">
          Odobrite uređaj samo ako isti broj piše na njegovom ekranu.
        </p>

        {loadFailure && (
          <div className="banner banner--error" role="alert">
            {loadFailure}
          </div>
        )}

        {devices === null && isLoading && (
          <p className="waiting-devices-empty" role="status">
            Učitavanje…
          </p>
        )}

        {devices !== null && devices.length === 0 && !loadFailure && (
          <p className="waiting-devices-empty">Nijedan uređaj ne čeka.</p>
        )}

        {devices !== null && devices.length > 0 && (
          <ul className="waiting-devices-list">
            {devices.map((device) => {
              const row = rows[device.id];
              if (!row) return null;
              return (
                <li key={device.id} className="waiting-device">
                  <div className="waiting-device-head">
                    <span className="waiting-device-code">
                      {spacedCode(device.verificationCode)}
                    </span>
                    <span className="waiting-device-kind">{KIND_LABEL[device.deviceType]}</span>
                  </div>
                  {row.approved ? (
                    <p className="waiting-device-approved" role="status">
                      Odobreno. Uređaj se sada sam povezuje.
                    </p>
                  ) : (
                    <>
                      <label className="waiting-device-field">
                        <span>Naziv</span>
                        <input
                          className="item-note-input"
                          type="text"
                          // The gateway takes 60, the cap of an approval in the cloud.
                          maxLength={60}
                          value={row.name}
                          disabled={row.working}
                          onChange={(e) => updateRow(device.id, { name: e.target.value })}
                        />
                      </label>
                      {row.failure && (
                        <div className="banner banner--error" role="alert">
                          {row.failure}
                        </div>
                      )}
                      <TouchButton
                        variant="primary"
                        size="lg"
                        disabled={row.working}
                        onClick={() => void approve(device)}
                      >
                        Odobri
                      </TouchButton>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <div className="modal-actions">
          <TouchButton
            variant="secondary"
            size="lg"
            disabled={isLoading}
            onClick={() => void load()}
          >
            Osveži
          </TouchButton>
          <TouchButton variant="secondary" size="lg" onClick={onClose}>
            Zatvori
          </TouchButton>
        </div>
      </div>
    </div>
  );
}
