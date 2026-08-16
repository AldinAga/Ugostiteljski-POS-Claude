export function getApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api';
}

export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Admin';
}