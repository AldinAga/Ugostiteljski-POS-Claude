import { useState } from 'react';
import { gatewayClient } from '@/api/gatewayClient';
import { useAuthStore } from '@/stores';
import { TouchButton } from './TouchButton';

type DeviceKind = 'pos' | 'kds';

interface AddDeviceDialogProps {
  onClose: () => void;
}

interface GeneratedCode {
  code: string;
}

const KINDS: { kind: DeviceKind; label: string }[] = [
  { kind: 'pos', label: 'Kasa' },
  { kind: 'kds', label: 'Kuhinjski ekran' },
];

const FAILED_MESSAGE =
  'Kod nije napravljen. Proverite vezu sa lokalnim uređajem i pokušajte ponovo.';

/**
 * The gateway's own Serbian reason when it refused (this device may not make codes, or too many
 * are live), so the person is told the truth instead of "check the connection". A message that
 * names an admin is not shown: the product has no such role for staff.
 */
function refusalMessage(error: unknown): string | null {
  const data = (error as { response?: { data?: { error?: { message?: unknown } } } } | undefined)
    ?.response?.data;
  const message = data?.error?.message;
  return typeof message === 'string' && message && !/admin/i.test(message) ? message : null;
}

/** The permission that lets a person manage the venue's devices (the same one the back office uses). */
export const ADD_DEVICE_PERMISSION = 'settings.manage';

/** Whether the cached session may add a device. A missing permission list allows nothing. */
export function canAddDevice(permissions: readonly string[] | undefined): boolean {
  return permissions?.includes(ADD_DEVICE_PERMISSION) ?? false;
}

/**
 * Adds another till or kitchen screen from a till that is already paired, through the gateway
 * alone: the gateway makes a 6-digit code (POST /api/pairing/generate) that the new device types
 * on its own pairing screen. It works with the internet down, which is its whole point; the cloud
 * learns of the device on a later heartbeat.
 *
 * The permission check only hides the dialog from people who would be refused anyway. The gateway
 * cannot see the staff session, so it lets any paired device make a code; this check is the only
 * place that rule is applied.
 */
export function AddDeviceDialog({ onClose }: AddDeviceDialogProps) {
  const permissions = useAuthStore((state) => state.user?.permissions);
  const [kind, setKind] = useState<DeviceKind>('pos');
  const [code, setCode] = useState<string | null>(null);
  const [isWorking, setIsWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  if (!canAddDevice(permissions)) return null;

  function chooseKind(next: DeviceKind) {
    // A code is made for one kind of device; showing the old one under a new choice would be wrong.
    setKind(next);
    setCode(null);
    setFailure(null);
  }

  async function makeCode() {
    setIsWorking(true);
    setFailure(null);
    setCode(null);
    try {
      const response = await gatewayClient.post<GeneratedCode>('/api/pairing/generate', {
        deviceType: kind,
      });
      if (typeof response?.code === 'string' && /^[0-9]{6}$/.test(response.code)) {
        setCode(response.code);
      } else {
        setFailure(FAILED_MESSAGE);
      }
    } catch (err) {
      setFailure(refusalMessage(err) ?? FAILED_MESSAGE);
    } finally {
      setIsWorking(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-device-title"
    >
      <div className="modal-card add-device-dialog">
        <h2 className="modal-title" id="add-device-title">
          Dodaj uređaj
        </h2>
        <p className="modal-subtitle">Unesite kod na novom uređaju.</p>

        <div className="add-device-kinds" role="group" aria-label="Vrsta uređaja">
          {KINDS.map(({ kind: option, label }) => (
            <TouchButton
              key={option}
              variant={kind === option ? 'primary' : 'secondary'}
              size="lg"
              aria-pressed={kind === option}
              onClick={() => chooseKind(option)}
            >
              {label}
            </TouchButton>
          ))}
        </div>

        {code && (
          <div className="add-device-result" role="status">
            <p className="add-device-code">{code}</p>
            <p className="add-device-hint">Kod važi 5 minuta.</p>
          </div>
        )}

        {failure && (
          <div className="banner banner--error" role="alert">
            {failure}
          </div>
        )}

        <div className="modal-actions">
          <TouchButton variant="secondary" size="lg" onClick={onClose}>
            Zatvori
          </TouchButton>
          <TouchButton
            variant="primary"
            size="lg"
            disabled={isWorking}
            onClick={() => void makeCode()}
          >
            Napravi kod
          </TouchButton>
        </div>
      </div>
    </div>
  );
}
