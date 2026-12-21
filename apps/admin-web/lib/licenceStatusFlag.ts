// Off by default: the limits/expiry UI exists only when NEXT_PUBLIC_LICENCE_STATUS_ENABLED is
// exactly "true" (GET /licence/status is not in the backend yet).
export const LICENCE_STATUS_ENABLED = process.env.NEXT_PUBLIC_LICENCE_STATUS_ENABLED === 'true';
