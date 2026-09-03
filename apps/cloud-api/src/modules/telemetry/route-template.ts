/**
 * Server-side re-implementation of the client's route templating
 * (apps/pos-web/src/utils/crashReporter.ts's `redactRoute`).
 *
 * PLAN.md B2/R2: "`route` needs server-side templating, not just redaction."
 * The client is supposed to template the route (drop query/fragment, turn
 * id-shaped segments into `:id`) before it ever builds the payload, but nothing
 * stops a malicious or buggy client from sending the raw, untemplated route —
 * this is an unauthenticated endpoint, so the client's own claim that it
 * templated is worth nothing. The server must re-derive the templated route
 * from whatever string arrives and never store the client's version verbatim.
 *
 * This is a deliberate PORT, not an import: cloud-api and pos-web do not
 * share a build step (see docs/crash-reporting.md, "Known duplication" — the
 * same reason the five client reporters are byte-identical copies rather
 * than a shared package). Keep this in lockstep with `redactRoute` in
 * apps/pos-web/src/utils/crashReporter.ts (and its four siblings) if either
 * changes — a divergence here would mean two different endpoints report two
 * different "route" values for what should be the same normalized template.
 */

import { redactText } from '../../common/logging/redaction';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Opaque high-entropy segment (base64url-ish, long) — order ids, nonces. */
const OPAQUE_SEGMENT_RE = /^[A-Za-z0-9_-]{24,}$/;

/**
 * Turns whatever route string the client sent into a reportable route
 * template. Query and fragment are DISCARDED, not redacted — a `?table=12`
 * carries no denylisted secret but is still per-shift data no crash report
 * needs, and dropping wholesale is the only rule immune to someone adding a
 * new query parameter later. Digit-run and UUID/opaque-token path segments
 * become `:id`.
 *
 * Byte-for-byte the same algorithm as `redactRoute` in the client reporters
 * (see the module header), applied here to `cloud-api`'s own `redactText`
 * (identical vocabulary to the client's, both mirroring
 * common/logging/redaction.ts) instead of importing across app boundaries.
 */
export function templateRoute(rawRoute: string): string {
  let path = rawRoute;

  // Strip the scheme, and the authority ONLY where an authority exists —
  // see the client's redactRoute for why owner-mobile's custom-scheme deep
  // links (`ugostiteljski://reports/<id>`) must NOT be treated as having a
  // host: that would silently eat the first real path segment.
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(path);
  if (scheme) {
    const name = (scheme[1] ?? '').toLowerCase();
    const rest = path.slice(scheme[0].length);
    if (name === 'http' || name === 'https') {
      const slash = rest.indexOf('/');
      path = slash === -1 ? '/' : rest.slice(slash);
    } else {
      path = `/${rest}`;
    }
  }

  const hashAt = path.indexOf('#');
  if (hashAt !== -1) path = path.slice(0, hashAt);
  const queryAt = path.indexOf('?');
  if (queryAt !== -1) path = path.slice(0, queryAt);
  if (path === '') return '/';

  const templated = path
    .split('/')
    .map((segment) => {
      if (segment === '') return segment;
      if (UUID_RE.test(segment)) return ':id';
      if (/^\d+$/.test(segment)) return ':id';
      if (OPAQUE_SEGMENT_RE.test(segment)) return ':id';
      return segment;
    })
    .join('/');

  return redactText(templated);
}

/** Matches crash_reports.last_route / first_route (varchar(500)). */
export const MAX_TEMPLATED_ROUTE_CHARS = 500;

/** Truncates a templated route to fit the storage column, matching the
 * client reporters' `cap()` truncation convention. Applied AFTER templating,
 * never before — templating on a truncated string could cut a segment in
 * half and template incorrectly. */
export function capRoute(route: string, max = MAX_TEMPLATED_ROUTE_CHARS): string {
  return route.length <= max ? route : `${route.slice(0, max)}…`;
}
