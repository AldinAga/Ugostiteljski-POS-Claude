import { licenceErrorMessage } from '@/lib/licence';
import { assertWritable, setLicenceLockLevel } from '@/lib/licenceLock';

/** The 402 answers a screen must show exactly once: blocked (4 reasons), expired, and no code. */
export type Case402 = {
  name: string;
  code?: string;
  reason?: string;
  level: 'writes' | 'full';
  text: RegExp;
};

const BLOCKED = /Licenca je blokirana\. Obratite se podršci/;
export const CASES_402: Case402[] = [
  {
    name: 'blocked suspended',
    code: 'licence_blocked',
    reason: 'suspended',
    level: 'full',
    text: /Licenca je suspendovana/,
  },
  {
    name: 'blocked revoked',
    code: 'licence_blocked',
    reason: 'revoked',
    level: 'full',
    text: /Licenca je opozvana/,
  },
  {
    name: 'blocked cancelled',
    code: 'licence_blocked',
    reason: 'cancelled',
    level: 'full',
    text: /Pretplata je otkazana/,
  },
  {
    name: 'blocked unknown',
    code: 'licence_blocked',
    reason: 'unknown',
    level: 'full',
    text: BLOCKED,
  },
  {
    name: 'subscription_expired',
    code: 'subscription_expired',
    level: 'writes',
    text: /Licenca je istekla\. Ova radnja/,
  },
  { name: 'no code', level: 'full', text: BLOCKED },
];

/** The error api/client.ts builds from a server 402. */
export const serverError = (c: Case402) =>
  Object.assign(new Error(licenceErrorMessage(402, c.code, c.reason) ?? ''), {
    status: 402,
    code: c.code,
    reason: c.reason,
  });

/** Put the lock store where this answer would have put it. */
export const lockLike = (c: Case402) =>
  setLicenceLockLevel(c.level, c.code ? { code: c.code, reason: c.reason } : {});

/** What apiClient does before any write: refuse locally with the same 402 shape. */
export const preflight = (endpoint: string) => async () => assertWritable(endpoint);
