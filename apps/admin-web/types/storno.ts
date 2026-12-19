// Storno approval threshold per location (cloud-api fiscal module).
// Wire shape of the cloud fiscal module (@RequireModule('fiscalization'), JWT).

/** GET/PUT /fiscal/storno-approval-threshold response. Money is integer minor units (para). */
export interface StornoThreshold {
  locationId: string;
  /** Requested value; 0 means every storno needs a manager PIN. */
  thresholdMinor: number;
  /** Bumped on every change; 0 = no row exists yet (default). */
  version: number;
  /** Version the till (gateway) last pulled; null until it pulled one. */
  appliedVersion: number | null;
  /**
   * Threshold of `appliedVersion` exactly as the till confirmed it. null with a non-null
   * appliedVersion = unknown (rows from before migration 0060); 0 is a real value.
   */
  appliedThresholdMinor: number | null;
  appliedAt: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** PUT body: thresholdMinor is an int 0..2147483647; bad body is 400, foreign location 404. */
export interface UpdateStornoThresholdBody {
  locationId: string;
  thresholdMinor: number;
}

export type StornoThresholdStatus = 'default' | 'pending' | 'applied';
