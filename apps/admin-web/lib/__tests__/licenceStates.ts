import { lockInfoForStatus, lockLevelForStatus, setLicenceLockLevel } from '@/lib/licenceLock';

/** Every licence state the owner can be in, with the refusal a write must show (null = allowed). */
export const WRITE_STATES: {
  name: string;
  status: { state: string; reason?: string };
  text: RegExp | null;
}[] = [
  { name: 'GRACE', status: { state: 'GRACE' }, text: null },
  { name: 'VALID', status: { state: 'VALID' }, text: null },
  { name: 'EXPIRED', status: { state: 'EXPIRED', reason: 'expired' }, text: /Licenca je istekla/ },
  { name: 'suspended', status: { state: 'EXPIRED', reason: 'suspended' }, text: /suspendovana/ },
  { name: 'revoked', status: { state: 'EXPIRED', reason: 'revoked' }, text: /opozvana/ },
  {
    name: 'cancelled',
    status: { state: 'EXPIRED', reason: 'cancelled' },
    text: /Pretplata je otkazana/,
  },
  {
    name: 'unknown',
    status: { state: 'EXPIRED', reason: 'unknown' },
    text: /Licenca je blokirana/,
  },
  { name: 'NONE', status: { state: 'NONE' }, text: /Nema aktivne licence/ },
];

/** Put the lock store where a fetched GET /licence/status would put it. */
export function applyLicenceState(status: { state: string; reason?: string }) {
  setLicenceLockLevel(lockLevelForStatus(status), lockInfoForStatus(status));
}

export const resetLicenceState = () => setLicenceLockLevel('none');

/** Disabled by itself or by a disabled fieldset around it (jest-dom is not set up in this app). */
export const isOff = (el: Element) =>
  (el as HTMLButtonElement).disabled || el.closest('fieldset[disabled]') !== null;
