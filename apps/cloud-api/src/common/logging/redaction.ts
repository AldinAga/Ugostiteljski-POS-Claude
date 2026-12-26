/**
 * Log redaction.
 *
 * ─── Why this shape (read before adding a bypass) ────────────────────────────
 *
 * There are two honest ways to keep secrets out of logs, and this file uses
 * BOTH, at different layers, because neither is sufficient alone:
 *
 *   1. ALLOWLIST at the producer (the strong control). The one place in
 *      cloud-api that turns a live HTTP request into a log record —
 *      RequestLoggingMiddleware — never touches `req.headers`, `req.body`,
 *      `req.cookies` or `req.user` at all. It enumerates the five fields it
 *      emits (method, path, statusCode, durationMs, correlationId) and copies
 *      nothing else. A secret cannot be redacted out of a record it was never
 *      copied into, and no future header (`x-device-credential`,
 *      `x-webhook-signature`, `authorization`) leaks by default. This is the
 *      opt-in half, and it is where the real safety comes from.
 *
 *   2. DENYLIST at the sink (defence in depth). Records reach the logger from
 *      places the allowlist does not govern: a serialized `Error` that happens
 *      to carry a `config`/`request` property (the shape every HTTP client
 *      library attaches), a `PostgresError` carrying the failing statement's
 *      parameters, an object a future call site passes without thinking. For
 *      those, `redactLogObject` deep-walks the record and censors by field
 *      NAME, plus two value-shaped rules (a JWT anywhere, a `Bearer …`
 *      anywhere) that catch secrets sitting under an innocuous key.
 *
 * The brief warns that "a redaction layer that is opt-out will eventually
 * leak", and that is correct — which is exactly why the denylist here is NOT
 * the primary control. It is the net under the allowlist, not the floor.
 *
 * The value-shaped rules matter more than they look. cloud-api has at least
 * one route that genuinely carries a credential in a place a name-based
 * denylist cannot see: the KDS WebSocket handshake accepts its token in the
 * query string (see the note in main.ts). `GET /ws/kds?token=eyJhbGciOi…`
 * would otherwise land in the access log as part of the URL, which is a
 * field name — `path` — that no sane denylist censors. `redactText` strips
 * it out of the URL and out of free-text messages.
 *
 * Everything here is pure and synchronous so it can be unit-tested without a
 * logger, a transport or a running Nest app — see redaction.spec.ts.
 */

export const REDACTED = '[REDACTED]';

/**
 * Field names whose VALUE is never safe to log, in normalized form: lowercased
 * with `-`, `_` and `.` stripped, so a single entry covers `Authorization`,
 * `authorization`, `x-device-credential`/`xDeviceCredential`,
 * `access_token`/`accessToken`, and so on.
 *
 * Sourced from an audit of what actually reaches this process:
 *   • `authorization` / `cookie`             — every authenticated HTTP request
 *   • `xdevicecredential` / `credential`     — SyncDeviceAuthGuard (site-gateway → cloud-api)
 *   • `xwebhooksignature` / `signature`      — inbound/outbound webhook signatures
 *   • `password` / `pin` / their hashes      — AuthController login bodies, EmployeeService
 *   • `mfasecret` / `totpsecret` / `otp`     — one-time codes (kept: cheap, and any future MFA)
 *   • `token` family                         — AuthTokenService, KdsGateway handshakes
 *   • `*key` / `*secret` family              — JWT_SECRET, EMPLOYEE_ASSERTION_PRIVATE_KEY,
 *                                              TURNSTILE_SECRET, FCM_SERVER_KEY,
 *                                              OBJECT_STORAGE_SECRET_ACCESS_KEY
 *   • `databaseurl` / `redisurl` / `dsn`     — connection strings embed a password
 */
export const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set([
  // Transport auth
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'bearer',
  // Credentials
  'password',
  'passwordhash',
  'passwd',
  'pin',
  'pinhash',
  'credential',
  'credentials',
  'devicecredential',
  'xdevicecredential',
  'credentialhash',
  'pinlookup',
  'keyhash',
  // Signed statements the gateway or a till accepts as proof of who someone is
  'assertion',
  'employeeassertion',
  'gatewayassertion',
  'approvalassertion',
  'ticket',
  'wsticket',
  // Tokens
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'sessiontoken',
  'jwt',
  'jwtsecret',
  // Second factor
  'mfasecret',
  'totpsecret',
  'otp',
  'otpsecret',
  'otpauthurl',
  'recoverycode',
  'recoverycodes',
  // Keys / signing material
  'secret',
  'clientsecret',
  'apikey',
  'apisecret',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'signature',
  'xwebhooksignature',
  'webhooksecret',
  'secretaccesskey',
  'accesskeyid',
  // Connection strings embed credentials
  'databaseurl',
  'redisurl',
  'connectionstring',
  'dsn',
]);

/**
 * Query-string parameter names stripped out of any URL that reaches the log.
 * Deliberately a superset of the field denylist's URL-plausible entries — a
 * `?key=` or `?sig=` in a presigned-URL callback is worth losing.
 */
const SENSITIVE_QUERY_PARAMS = [
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth',
  'authorization',
  'credential',
  'password',
  'passwd',
  'pin',
  'otp',
  'secret',
  'key',
  'apikey',
  'api_key',
  'signature',
  'sig',
  'x-amz-signature',
  'x-amz-credential',
];

const QUERY_PARAM_RE = new RegExp(
  `([?&])(${SENSITIVE_QUERY_PARAMS.map((p) => p.replace(/[-[\]{}()*+?.\\^$|]/g, '\\$&')).join(
    '|'
  )})=([^&#\\s"']*)`,
  'gi'
);

/**
 * A compact JWS/JWT: three base64url segments, the first of which starts with
 * `eyJ` (base64url of `{"`). Matching on the header prefix rather than on
 * "three dot-separated blobs" keeps this from eating version strings, IPv4
 * addresses, package specifiers or file paths.
 */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

/** `Authorization: Bearer <anything>` rendered into a string. */
const BEARER_RE = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

/** Normalizes a key for denylist lookup: `X-Device-Credential` → `xdevicecredential`. */
export function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[-_.\s]/g, '');
}

export function isSensitiveFieldName(name: string): boolean {
  return SENSITIVE_FIELD_NAMES.has(normalizeFieldName(name));
}

/**
 * Scrubs secret-SHAPED substrings out of free text: log messages, URLs, error
 * messages. This is the rule that catches a credential sitting under a field
 * name no denylist would flag (`msg`, `path`, `url`).
 */
export function redactText(text: string): string {
  return text
    .replace(QUERY_PARAM_RE, `$1$2=${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
}

const MAX_DEPTH = 8;

/**
 * Deep-copies a log record, replacing the value of any denylisted field with
 * `[REDACTED]` and scrubbing secret-shaped substrings out of every string.
 *
 * Cycle-safe (pino would throw on a circular record otherwise) and
 * depth-capped: beyond MAX_DEPTH the subtree is replaced with a marker rather
 * than walked, so a pathological object graph cannot turn one log line into an
 * unbounded amount of work on the request path.
 */
export function redactLogObject<T>(value: T): T {
  return walk(value, 0, new WeakSet<object>()) as T;
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactText(value);

  if (value === null || typeof value !== 'object') return value;

  if (depth >= MAX_DEPTH) return '[Object depth limit exceeded]';

  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);

  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => walk(item, depth + 1, seen));
    }

    // Buffers/typed arrays: never useful in a log, and a Buffer of a decrypted
    // MFA secret or a raw webhook body is exactly the thing this file exists
    // to stop. Summarize instead of dumping bytes.
    if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
      return `[Binary ${(obj as ArrayBufferView).byteLength ?? 0} bytes]`;
    }

    if (obj instanceof Date) return obj.toISOString();
    if (obj instanceof Map || obj instanceof Set) {
      return walk([...(obj as Iterable<unknown>)], depth + 1, seen);
    }

    // Errors are logged constantly and their own enumerable properties are
    // where libraries stash request context (and therefore headers). Keep the
    // three fields that matter, walk the rest.
    if (obj instanceof Error) {
      const out: Record<string, unknown> = {
        type: obj.name,
        message: redactText(obj.message),
      };
      if (obj.stack) out.stack = redactText(obj.stack);
      for (const key of Object.keys(obj)) {
        if (key === 'name' || key === 'message' || key === 'stack') continue;
        out[key] = redactKeyed(key, (obj as unknown as Record<string, unknown>)[key], depth, seen);
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(obj as Record<string, unknown>)) {
      out[key] = redactKeyed(key, v, depth, seen);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function redactKeyed(key: string, value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (isSensitiveFieldName(key)) {
    // Censor the value outright rather than scrubbing it. `password: 'hunter2'`
    // matches no value-shaped rule, so name-based censoring is the only thing
    // that catches it — and `undefined`/`null` are preserved so "the field was
    // absent" and "the field was present and censored" stay distinguishable.
    return value === undefined || value === null ? value : REDACTED;
  }
  return walk(value, depth + 1, seen);
}
