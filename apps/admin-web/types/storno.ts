// Storno approval threshold per location (cloud-api fiscal module).
// DRAFT contract (chat 9): keep every field of the wire shape here so the final contract is a one-file fix.

/** GET/PUT /fiscal/storno-approval-threshold response. Money is integer minor units (para). */
export interface StornoThreshold {
  locationId: string;
  /** Requested value; 0 means every storno needs a manager PIN. */
  thresholdMinor: number;
  /** Bumped on every change; 0 = no row exists yet (default). */
  version: number;
  /** Version the till (gateway) last pulled; null until it pulled one. */
  appliedVersion: number | null;
  appliedAt: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** PUT body. Unknown fields are rejected (400) by the server. */
export interface UpdateStornoThresholdBody {
  locationId: string;
  thresholdMinor: number;
}

export type StornoThresholdStatus = 'default' | 'pending' | 'applied';
