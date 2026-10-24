/**
 * Crash Report Types
 *
 * Wire types for reading `crash_reports` (the viewer moves to Centralni admin in phase 3;
 * POS itself only ingests, see apps/cloud-api/src/modules/telemetry). One row
 * per deduplicated incident, keyed on `(app, appVersion, fingerprint)` - see
 * `docs/crash-reporting.md` for the full contract the ingest route implements.
 *
 * List pagination reuses the generic cursor codec in `pagination.ts` and the
 * `{ items, pagination }` envelope - PLAN.md R4 point 5 pins keyset
 * pagination here specifically (offset would skip/repeat rows because
 * `crash_reports` is inserted into continuously), ordered
 * `last_reported_at DESC, id DESC`. The generic cursor only carries one
 * `(field, value)` pair, so the composite position is packed into `value` as
 * `"<lastReportedAt ISO>|<id>"` under a single synthetic field name rather
 * than inventing a second cursor shape.
 */
import { type Cursor, type PaginatedResponse, decodeCursor, encodeCursor } from './pagination';

/**
 * `crash_reports.app` enum values on the wire - mirrors cloud-api's
 * `crashReportAppEnum` (`apps/cloud-api/src/database/schema/index.ts`) and
 * the four client crash reporters (the database enum still carries the retired central web
 * app's label for historical rows; it is no longer accepted on ingest). Kept as a runtime array (not a bare union)
 * so a consumer can validate/enumerate it, matching this package's
 * `ERROR_CODES` convention.
 */
export const CRASH_REPORT_APPS = ['pos-web', 'kds-web', 'admin-web', 'owner-mobile'] as const;

export type CrashReportApp = (typeof CRASH_REPORT_APPS)[number];

export interface CrashReportViewport {
  readonly width: number;
  readonly height: number;
}

/**
 * One sample of a crash incident - either the first-received (immutable) or
 * latest-received (refreshed on every accepted report for the same dedupe
 * key) sample. Both are *received*, not *occurred*: the client's `occurredAt`
 * clock is untrusted, so a queued crash from yesterday can be received after
 * today's live one. Consumers must label these "first/latest received", not
 * "first/latest occurred" (PLAN.md B1/R3).
 */
export interface CrashReportSample {
  readonly errorName: string;
  readonly errorMessage: string;
  readonly stack: string | null;
  readonly componentStack: string | null;
  readonly route: string;
  readonly userAgent: string | null;
  readonly viewport: CrashReportViewport | null;
  readonly online: boolean | null;
  /** Client clock, untrusted - informational only. ISO 8601. */
  readonly occurredAt: string;
}

/**
 * One row of a crash-report list. `message` is the latest-received
 * sample's `errorMessage` - the list view cannot show both samples, so it
 * shows the one that reflects what is currently happening.
 */
export interface CrashReportListItem {
  readonly id: string;
  readonly app: CrashReportApp;
  readonly appVersion: string;
  /** Latest-received error message. NOT necessarily the most recently occurring one. */
  readonly message: string;
  readonly reportCount: number;
  /** Client clock (`occurredAt` on the first sample). ISO 8601. */
  readonly firstSeenAt: string;
  /** Client clock (`occurredAt` on the latest sample). ISO 8601. */
  readonly lastSeenAt: string;
  /** Server receipt clock - authoritative for ordering. ISO 8601. */
  readonly firstReportedAt: string;
  /** Server receipt clock - authoritative for ordering. ISO 8601. */
  readonly lastReportedAt: string;
}

export type CrashReportListResponse = PaginatedResponse<CrashReportListItem>;

/** One crash report - both samples in full, plus counters/clocks. */
export interface CrashReportDetail {
  readonly id: string;
  readonly app: CrashReportApp;
  readonly appVersion: string;
  readonly fingerprint: string;
  readonly reportCount: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly firstReportedAt: string;
  readonly lastReportedAt: string;
  readonly createdAt: string;
  readonly firstReceived: CrashReportSample;
  readonly lastReceived: CrashReportSample;
}

/** The decoded position a crash-report list cursor points at. */
export interface CrashReportKeysetCursor {
  /** ISO 8601, matching `crash_reports.last_reported_at` for the row the page ended on. */
  readonly lastReportedAt: string;
  readonly id: string;
}

/** Synthetic field name packed into the generic cursor - see file header. */
const CRASH_REPORT_CURSOR_FIELD = 'last_reported_at,id';
const CRASH_REPORT_CURSOR_SEPARATOR = '|';

/**
 * Encodes the `(last_reported_at, id)` keyset position of the last row on a
 * page into an opaque cursor, via the shared codec in `pagination.ts`.
 */
export function encodeCrashReportCursor(position: CrashReportKeysetCursor): Cursor {
  return encodeCursor({
    field: CRASH_REPORT_CURSOR_FIELD,
    value: `${position.lastReportedAt}${CRASH_REPORT_CURSOR_SEPARATOR}${position.id}`,
    direction: 'forward',
  });
}

/**
 * Decodes a crash-report list cursor back into its `(last_reported_at, id)`
 * position. Returns `null` for anything that is not one of ours - a
 * truncated, hand-edited, stale-format, or foreign-resource cursor must
 * degrade to "invalid cursor", not throw.
 */
export function decodeCrashReportCursor(cursor: Cursor): CrashReportKeysetCursor | null {
  const decoded = decodeCursor(cursor);
  if (!decoded || decoded.field !== CRASH_REPORT_CURSOR_FIELD) return null;
  if (typeof decoded.value !== 'string') return null;

  const separatorIndex = decoded.value.lastIndexOf(CRASH_REPORT_CURSOR_SEPARATOR);
  if (separatorIndex <= 0 || separatorIndex === decoded.value.length - 1) return null;

  const lastReportedAt = decoded.value.slice(0, separatorIndex);
  const id = decoded.value.slice(separatorIndex + 1);
  return { lastReportedAt, id };
}
