import { licenceErrorMessage } from '@/lib/licence';

/** The error api/client.ts builds for a refused read. */
export const http = (status: number, code?: string) =>
  Object.assign(new Error(licenceErrorMessage(status, code) || `HTTP ${status}`), { status, code });
