// GET /licence/status. The endpoint is not in cloud-api yet; this is the contract agreed with the
// backend chat. `limits` keys are free-form; `usage` only covers locations/devices/users.

export type LicenceState = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

export interface LicenceUsage {
  locations: number;
  devices: number;
  users: number;
}

export interface LicenceStatus {
  state: LicenceState;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  modules: string[];
  /** A key with value null is unlimited; an absent key is unknown. */
  limits: Record<string, number | null>;
  usage: LicenceUsage;
}

export type WarningLevel = 'none' | 'd14' | 'd7' | 'd1' | 'expired';
