// GET /licence/status. The endpoint is not in cloud-api yet; this is the contract agreed with the
// backend chat. `limits` keys are free-form; `usage` only covers locations/devices/users.

export type LicenceState = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

/** Why a licence is EXPIRED (cloud-api licence-reason.ts). Only 'expired' is a real end of the period. */
export type LicenceReason = 'expired' | 'suspended' | 'revoked' | 'cancelled' | 'unknown';

export interface LicenceUsage {
  locations: number;
  devices: number;
  users: number;
}

export interface LicenceStatus {
  state: LicenceState;
  /** Only with state EXPIRED, and only from a server that sends it; any value but 'expired' is a block. */
  reason?: LicenceReason | string | null;
  /** Trial licence (cloud-api #668); absent on older servers. */
  trial?: boolean;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  modules: string[];
  /** A key with value null is unlimited; an absent key is unknown. */
  limits: Record<string, number | null>;
  usage: LicenceUsage;
}

export type WarningLevel = 'none' | 'd14' | 'd7' | 'd1' | 'expired';
