import { LICENCE_STATUS_ENABLED } from '@/lib/licenceStatusFlag';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';

/** True only when the licence status was fetched and is EXPIRED; loading/error/flag off = false. */
export function useLicenceLocked(): boolean {
  return useLicenceStatus(LICENCE_STATUS_ENABLED).data?.state === 'EXPIRED';
}
