export function getApiUrl(): string {
  // cloud-api listens on port 3000 with a global "/api/v1" prefix (see
  // apps/cloud-api/src/main.ts) — not a separate "/api" root.
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api/v1';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Admin';
}