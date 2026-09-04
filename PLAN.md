# PLAN v4 — Move JWT auth off localStorage into httpOnly cookies (L-4 remediation)

Round 4. Round 3 confirmed the reverse-proxy architecture itself is sound
(Next.js 14.2.35's external `rewrites()` genuinely passes through
`Set-Cookie`, nginx is confirmed the correct mechanism for this repo's
checked-in Docker/Compose deployment) and closed 6 of round 2's 7 findings.
One Critical (rollout sequencing) and 6 Important findings remained — all
addressed below, marked **[R3]**. **Scope decision, made with the user:**
this plan targets the repository's checked-in Docker/Compose deployment.
Production delivery of pos-web/kds-web currently happens via an
unspecified CDN/edge mechanism outside this repository (confirmed —
`.github/workflows/release.yml` explicitly does not build/deploy these
frontend images) — **that production mechanism is out of this plan's
scope and is called out as an explicit open item for the infra owner**,
not something this plan invents a design for blind.

Round 3 (superseded text below, kept for history) — v2 fixed round-1's
6 Critical + 8 Important findings but Sol's
round-2 review found the core premise unsound: a fully cross-site cookie
(4 separate frontend origins, one API origin, no shared parent domain) is
**not reliably deliverable** in real browsers — Safari's Full Third-Party
Cookie Blocking and Firefox's state partitioning mean `SameSite=None;
Secure` cookies frequently never reach the browser's cookie jar for a
cross-site relationship, silently. Round 2 also found 5 more Critical
defects downstream of that premise (session collision across the 3 tenant
apps sharing one cookie name/host; a CORS-allowlist hole letting any
tenant-app origin read the central CSRF token; missing `jti` breaking the
CSRF design; wrong guard order breaking tenant context entirely; frontend
logout never calling the new server logout route) plus 7 Important ones.

**[R2] marks this round's changes.** The structural fix, decided with the
user: introduce a same-origin reverse proxy in front of every frontend app,
so each app's browser-visible origin is genuinely first-party with the
cookie cloud-api sets for it. This is a larger, real change (new proxy
infrastructure, one per app) — accepted as necessary because there is no
smaller design that is actually deliverable across target browsers.

## Background (unchanged from v2, condensed)

Only L-4 (JWT readable in browser storage/memory-if-XSS) from
`REMEDIATION_PLAN.md` survives current-code verification; scope is 4 apps
(pos-web, kds-web, admin-web, central-admin-web), not the 2 originally
named. `owner-mobile` (OS-keychain storage) is out of scope. No refresh
token exists or is being added. `docs/adr/ADR-0010-authentication.md`'s
Keycloak/OIDC architecture is unimplemented and out of scope.

## Goal

Every frontend app's browser origin becomes same-site with the cloud-api
host it actually talks to, via a same-origin reverse proxy per app. The
session cookie cloud-api sets is then first-party from that browser's
point of view — reliably delivered by every target browser, and
*structurally* isolated per app (no shared cookie jar between pos-web and
admin-web, because their proxied origins are different hosts entirely,
same as any two unrelated websites are cookie-isolated today). CSRF
double-submit, token-type separation, and the WS-ticket mechanism from v2
are retained with round-2's fixes applied.

## Non-goals (unchanged)

Refresh tokens, Keycloak/OIDC, `deviceCredential.ts`/Site Gateway LAN auth,
owner-mobile storage (except the narrow tenant-header fix in F.4),
`tables`/`shifts` schema.

## A. Reverse-proxy architecture — **[R2] new, structural fix for the cross-site-cookie problem**

**Principle:** every frontend app serves `/api/*` (and, for pos-web/kds-web,
the WS upgrade path) from its OWN origin, proxied server-side to cloud-api.
The browser never makes a cross-site request to cloud-api directly; it
always talks to its own app's origin, which forwards to cloud-api behind
the scenes. Cookies cloud-api sets in response to a proxied request are
scoped by the proxy to that app's own origin (`Domain` unset — host-only,
or explicitly the app's own hostname — never cloud-api's hostname and
never a shared parent domain).

### A.1 admin-web, central-admin-web (Next.js — proxy via built-in rewrites)

Both already run a Node server (Next.js) capable of server-side proxying.
Add a Next.js `rewrites()` config forwarding `/api/backend/*` → cloud-api's
real URL (server-side env var, e.g. `CLOUD_API_INTERNAL_URL`, not the
public one). **[R5]** Include cloud-api's `api/v1` global prefix in the
rewrite destination for admin-web (`.../api/v1/*`); for central-admin-web,
target the `/api/v1/central` prefix specifically (matching this repo's
existing `CENTRAL_ADMIN_WEB_PUBLIC_API_URL` convention in
`docker-compose.yml`, which already points at `.../api/v1/central`) — do
not bare-forward to cloud-api's root the way the earlier nginx example
mistakenly did before its own round-5 correction above. The frontend's
API client calls its OWN origin's `/api/backend/*` path — never
cloud-api's hostname directly.

**[R3] Superseded: round-2's claim that `Origin` needed to move to the
proxy layer was wrong** — verified both proxy mechanisms forward the
browser's real `Origin` header through unchanged. cloud-api keeps doing
Origin validation itself (B.1, unchanged in shape from v2) using the real
browser `Origin` it still receives. See A.4 (below) for the proxy's actual
job: a route-scoped trust boundary, not Origin validation.

**[R3] Decided, verified against the actual installed version
(`pnpm-lock.yaml` resolves both apps to Next.js 14.2.35):** use external
`rewrites()` (not a Route Handler) for the proxy transport — confirmed
this version's compiled proxy path streams the request/response and
passes through ordinary and multiple `Set-Cookie` headers unmodified, with
no stripping. **If a Route Handler is ever used instead for some other
reason**, it must copy each upstream `Set-Cookie` header **separately**
(a naive `headers.get('set-cookie')` on a multi-cookie response folds
them into one comma-joined string, which browsers do not parse back into
two cookies — a documented Next.js Route Handler pitfall) — this plan
defaults to `rewrites()` specifically to avoid needing that hazard at all.

**[R3] Correction: the browser's `Origin` header is NOT stripped by
either proxy mechanism** — `rewrites()` forwards the incoming request's
headers largely unchanged (it changes `Host`, not `Origin`), and nginx
does the same by default. **cloud-api still sees the real browser
`Origin` on every proxied request** — A.3/B.1's Origin-validation logic
therefore stays in cloud-api as originally designed in v2/B.1, it is
**not** moved to the proxy layer (correcting this round's earlier,
now-superseded claim that it needed to move). The proxy's job is
transport (making the cookie first-party); Origin validation for
login/CSRF stays where the session logic already lives.

Cookie attributes, explicit: `Domain` unset (host-only, defaults to the
app's own origin as seen by the browser — genuinely first-party). **[R3]
`Path=/`, explicitly** — a cookie scoped to cloud-api's internal path
(e.g. `Path=/api/v1`) would not be sent by the browser back to the app's
proxied `/api/backend/*` path, since the browser only knows about the
proxy's path, not cloud-api's internal routing; set the cookie's `Path`
to cover whatever the browser-visible proxied path actually is (`/`, or
narrower if the proxy path prefix is consistent — verify at
implementation time and keep set/clear consistent per A.2's centralized
option-builder).

### A.2 pos-web, kds-web — **[R3] deployment mechanism confirmed, scope narrowed**

**[R3] Verified, not hypothetical:** both apps' production Docker stage is
`nginx:1.27-alpine` (`infrastructure/docker/Dockerfile.pos-web`,
`Dockerfile.kds-web`), both install the same
`infrastructure/docker/nginx-spa.conf`, both are exposed via
`docker-compose.yml`. **This plan's scope is exactly this checked-in
Docker/Compose deployment** — extend `nginx-spa.conf` (or a per-app
override) with the proxy config below. **Production delivery of these two
apps' static bundles reportedly also happens via a CDN/edge mechanism not
present in this repository** (`.github/workflows/release.yml` does not
build/deploy these images) — that mechanism needs an equivalent
same-origin proxy capability before this migration can go live there; this
plan does not design it blind. **Flag this to the infra owner as a
blocking prerequisite for any non-Compose production rollout** and
document it as such rather than silently assuming Compose is how
production actually runs.

**[R3] Scope of what moves behind the proxy — narrower than v2/v3 implied.**
`pos-web` talks to **two** distinct backends today: cloud-api (PIN login,
catalog, some order operations — `api/client.ts`) and the on-prem Site
Gateway (local orders, payments, printing, fiscalization, pairing —
`gatewayClient.ts`), the latter authenticated by the separate
`X-Device-ID`/`X-Device-Credential` pair this plan explicitly does not
touch. **Only cloud-api HTTP calls and the KDS WebSocket path move behind
the same-origin proxy. `gatewayClient.ts`'s traffic to the local Site
Gateway is unaffected and stays direct**, matching the documented local
deployment topology (`docs/architecture/deployment-topology.md`) — do not
route LAN gateway traffic through the cloud-api proxy.

nginx config, explicit (extends `nginx-spa.conf`), **[R4] corrected per
round-4 finding I3** (upstream scheme must be `http://`, not a `ws://`
pseudo-scheme; exact-match the real gateway path):
```
location ^~ /api/backend/central/ {
    return 404;
}
location /api/backend/ {
    proxy_pass http://cloud-api:3000/api/v1/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header <proxy-identity-header-name> "<value, via envsubst>";
}
location = /ws/kds {
    proxy_pass http://cloud-api:3000/ws/kds;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header <proxy-identity-header-name> "<value, via envsubst>";
    proxy_read_timeout 3600s;
}
```
**[R6] Explicit proxy-layer deny added, per round-6 finding**: pos-web and
kds-web's tenant-app proxy has no legitimate reason to ever forward a
`/central/*` path — the `location ^~ /api/backend/central/ { return 404;
}` block above (checked before the general catch-all, `nginx`'s `^~`
modifier ensures this) makes that a real proxy-layer denial, not just a
server-side identity check (A.4's original text required this
proxy-layer allowlist but the earlier config example didn't actually
implement it — fixed here). admin-web needs the equivalent: its
`middleware.ts` (A.1) must reject (404/403) any request path containing
`/central/` before it ever reaches the identity-header-injection step,
for the same reason.

**[R5] Two corrections from round-5 review:**
- `proxy_pass` for the HTTP location must include cloud-api's global route
  prefix (`app.setGlobalPrefix('api/v1')` in `main.ts`, confirmed) — a bare
  `http://cloud-api:3000/` would map `/api/backend/auth/login` to a
  nonexistent `/auth/login` on cloud-api instead of the real
  `/api/v1/auth/login`. Fixed above.
- The WS `location` block now also sets the proxy-identity header,
  matching A.4's "every forwarded request carries it" requirement (v5 left
  this location without it, an oversight, not a deliberate WS exemption —
  fixed above for consistency, even though the WS path's actual trust
  boundary is the single-use ticket from B.5, not this header; sending it
  anyway costs nothing and keeps the two proxied paths uniform).

(No `proxy_pass_header Set-Cookie` needed — nginx passes response headers
through by default. `cloud-api:3000` matches this repo's actual Compose
service name/port, confirmed against `docker-compose.yml`.)

**[R4] WS path correction:** the real gateway path is `/ws/kds`
(`kds.gateway.ts`), **not** `/ws` as earlier draft text in this plan said
(C.2 below is corrected to match) — use `location = /ws/kds` (exact
match) for isolation, not a prefix match.

**[R4] Idle-timeout policy, decided (round-4 finding I3 — no existing
heartbeat/ping protocol exists in either WS client to size a timeout
against, so this plan sets a concrete policy instead of referencing a
mechanism that isn't there):** `proxy_read_timeout 3600s` (generous,
covers realistic idle gaps between KDS board events without inventing a
new heartbeat protocol) combined with the existing client-side
reconnect-on-unexpected-close logic already present in both apps' WS
hooks — an idle connection nginx eventually closes is treated by the
client exactly like any other unexpected close (reconnect, fetch a fresh
ticket, resubscribe), not as a distinct failure class needing new
handling. Building a real ping/heartbeat protocol is explicitly out of
scope for this plan (H) — this timeout value is a pragmatic choice, not a
claim that the underlying liveness problem is "solved."

- A rolling replacement of the nginx container terminates its active WS
  tunnels — recoverable via the same reconnect-on-close path above. Add a
  test that simulates a mid-session proxy replacement and confirms the
  client reconnects, fetches a new ticket, and resubscribes successfully.
- Where the serving environment supports it, run at least two proxy
  instances so a rolling replacement doesn't take all WS traffic down at
  once — out of scope to build new HA infrastructure in this plan if none
  exists today, but call it out as a known availability gap if the current
  deployment is single-instance.

### A.3 What this structurally fixes (no code-level workaround needed)

- **Round-2 finding #1** (cross-site cookie unreliability): moot — every
  cookie is now first-party from the browser's perspective.
- **Round-2 finding #2** (session collision between pos-web/kds-web/
  admin-web sharing one cookie/host): moot — each app's proxy gives it a
  distinct origin, so browser-level cookie isolation (the same mechanism
  that keeps `example.com` and `unrelated.com` cookies apart) does the
  separation for free. **v2's distinct `tenant_*`/`central_*` cookie
  NAMES are no longer strictly required for collision-avoidance** (each
  app has its own cookie jar now) but keep them anyway for defense-in-depth
  and clearer logs/debugging — no reason to remove that part of v2.
- **Round-2 finding #3** (CORS allowlist as a central-CSRF-token oracle):
  addressed structurally by A.4's route-allowlist below, **not** by CORS
  alone. **[R3] Correction: CORS does not "reject" a request** — it only
  controls whether browser JS can *read* a cross-origin response; a
  "simple" cross-origin request can still reach the server and execute
  side effects even when CORS would block the browser from reading the
  reply. Do not rely on CORS narrowing as the actual access-control
  mechanism (v2/v3 both stated this imprecisely) — A.4's authenticated
  proxy-identity header plus a server-side route matrix is what actually
  prevents an unauthorized caller from reaching `/central/*`, not CORS.
  CORS narrowing (tightening `corsOrigins` for these routes) is still
  worth doing as defense-in-depth for the read-access-to-response angle,
  but state it as that, not as the primary control.
- **[R3] Confirmed non-issue for owner-mobile**: verified — owner-mobile
  ships as a native Android/iOS app using Axios over React Native's native
  HTTP stack, which has no CORS concept at all (CORS is a browser-enforced
  mechanism). The one exception is `owner-mobile`'s `Platform.OS === 'web'`
  fallback path (an Expo Web build, if one is ever actually deployed) —
  that path would be CORS-subject like any browser client; it is already
  out of this plan's scope per the Background section, but note this for
  whoever owns that fallback path if it's ever activated for real.

### A.4 Proxy trust boundary and route allowlist — **[R3] new, required (round-3 finding)**

**A proxy that blindly forwards everything under `/api/*` is a bigger,
undifferentiated trust boundary than the direct-to-cloud-api model it
replaces** — a misconfigured or compromised tenant-app proxy (pos-web,
kds-web, admin-web) must not become a generic relay capable of reaching
`/central/*` routes just because nothing stops it at the network level.
Required, for every proxy (A.1 and A.2):

- Each proxy forwards **only** an explicit allowlist of path prefixes
  appropriate to its app: tenant proxies (pos-web, kds-web, admin-web)
  forward tenant auth/API/WS paths only, and are configured to **never**
  forward anything under `/central/*`. central-admin-web's proxy forwards
  **only** `/central/*` paths.
- Each proxy adds its own authenticated identity to every forwarded
  request — a per-app credential header, one value per app, held only by
  that app's proxy config/env, never client-supplied or overridable by
  anything the browser sends — strip any client-supplied value for this
  header name before adding the proxy's real one.
- cloud-api **must** (not "may") authenticate that per-proxy identity
  header and enforce an identity-to-route-class matrix server-side: the
  central-admin-web identity may reach `/central/*`; tenant-app identities
  may reach tenant routes; neither may reach the other's routes even if
  the network path is technically open. This is defense-in-depth on top of
  the path-prefix allowlist at the proxy layer, not a replacement for it.
- No proxy configuration accepts a client-controlled upstream target or
  behaves as a generic open forward-proxy — every upstream is a fixed,
  hardcoded target in that proxy's own config.

**[R4] Concrete implementation mechanism, decided (round-4 finding I1 —
the previous wording assumed rewrites could inject headers, which
Next.js's rewrite config genuinely cannot do):**

- **admin-web, central-admin-web (Next.js):** `rewrites()` alone cannot
  add or strip request headers (verified against the installed Next.js
  14.2.35 types — rewrite entries support `source`/`destination`/`has`/
  `missing` only, no header injection). Add a Next.js `middleware.ts` that
  runs before the rewrite: it strips any client-supplied value for the
  proxy-identity header name, then sets the real one (read from a
  server-only env var, never exposed to the client bundle), and lets the
  request continue to the `rewrites()`-configured proxy target. This keeps
  `rewrites()` doing the actual proxying (which correctly passes through
  `Set-Cookie`, per A.1) while `middleware.ts` handles the one thing
  rewrites can't.
- **pos-web, kds-web (nginx):** the identity header is added via
  `proxy_set_header <header-name> "<value>";` in the nginx `location`
  block. **[R4]** nginx's static config files (copied into `conf.d` at
  image build time, per the existing `Dockerfile.pos-web`/
  `Dockerfile.kds-web`) do **not** interpolate runtime environment
  variables — a per-app secret cannot simply be referenced as `$VAR` in
  the checked-in `nginx-spa.conf` and expect it to resolve at container
  start. Add an entrypoint step that runs `envsubst` (the standard nginx
  Docker image pattern) over a config template before nginx starts, or
  bake the value in at build time via a build arg if runtime rotation
  isn't needed for this credential class (decide per the rotation note
  below).
- **Secret provisioning, matching this repo's existing convention:**
  reuse the pattern already used for `JWT_SECRET` in `docker-compose.yml`
  (`${NAME:?...}` — a mandatory `.env`-sourced value, no default, compose
  refuses to start without it) for each app's proxy-identity secret. The
  Terraform SSM SecureString module exists in this repo but is
  **not yet wired into these containers** (verified) — this plan does not
  wire it in (out of scope, F) and uses the same manual `.env` mechanism
  already governing every other secret in this deployment target.
  Rotation: **manual, via redeploy** (change the `.env` value, restart the
  affected proxy and cloud-api) — no live rotation/overlap mechanism is
  built in this round; document this as a known operational limitation,
  consistent with how `JWT_SECRET` itself is already rotated in this repo
  (i.e., no worse than the existing precedent).
- **Requests with no proxy-identity header at all** (owner-mobile's direct
  native calls; Site Gateway's own direct calls, if any exist) are simply
  never granted access to `/central/*` — there is nothing in scope that
  needs a non-proxied caller to reach central routes, so "no identity
  header" and "unauthorized for central routes" are the same outcome, not
  a separate case requiring special handling.

## B. CSRF, token type, guard fixes — v2's design, carrying round-2's fixes

### B.1 CSRF token delivery and session binding — **[R2] fixed per round-2 finding #4**

- Every access token (tenant and central) gets a `jti` (fresh UUID) at
  issuance, in addition to `tokenType` (A.6 in v2, unchanged).
- The CSRF value returned in the login/bootstrap JSON body is bound to that
  session's `jti` (signed `{csrfId, jti}` as v2 described) — **[R2]**
  bootstrap does **not** rotate the CSRF value on every call; it returns
  the *existing* value for that session if the session is already valid
  (derives it deterministically from the session's own `jti`, so two tabs
  open on the same session get the identical CSRF value, not a fresh one
  each that invalidates the other).
- **[R2]** Each app's frontend has a single-flight bootstrap barrier:
  nothing that requires the CSRF token (any mutating request, the WS-ticket
  fetch) fires before the bootstrap call has resolved once, on page load.
  Concurrent triggers (multiple components mounting at once) share the one
  in-flight bootstrap promise rather than firing it multiple times.
- **[R2]** Login/MFA-verify/bootstrap responses set `Cache-Control:
  no-store` (prevents a shared/browser cache from ever serving a stale
  session body).
- **[R2]** Missing or invalid CSRF cookie with an otherwise-valid session
  cookie: reject the mutating request (403) — do not attempt silent
  recovery/regeneration in this round; if the CSRF cookie is somehow gone,
  the frontend's next bootstrap call re-establishes it (bootstrap is a safe
  GET, not CSRF-gated).

### B.2 Token type — **[R2] fixed per round-2 finding #8: the MFA-pending token needs a type too**

Three mutually exclusive `tokenType` values now, not two: `'access'`,
`'ws-ticket'`, `'mfa-pending'`. `verifyPendingToken()` (central-auth)
requires `tokenType === 'mfa-pending'` **and** the existing `scope:
'central_admin_mfa_pending'` check (both, not either — keep the existing
scope check as-is, add the type check alongside it). Tests: all three
types cross-rejected by each other's verification path.

### B.3 Guard order — **[R2] fixed per round-2 finding #5, the most load-bearing fix this round**

Current registration order in `app.module.ts` is `TenancyGuard` before
`JwtAuthGuard`, which means `TenancyGuard` rejects a request with no
client-supplied tenant selector *before* `JwtAuthGuard` ever runs — so
"derive `tenantId` from the verified token inside `JwtAuthGuard`" (v2's
B.5) never gets a chance to help a headerless request, because the request
is already rejected by that point.

**[R2] Fix: reorder to `JwtAuthGuard` before `TenancyGuard`** for every
route where both apply (audit `@SkipAuth()`/`@SkipTenancy()` combinations
across all controllers as part of this change — reordering must not
accidentally change behavior for a route that intentionally skips one but
not the other). `JwtAuthGuard`, once it runs first, sets `employeeId`,
`tenantId` (from the token), `authMethod`, and `jti` on the request.
`TenancyGuard` then validates any route-specific client-supplied tenant
selector (query/body/param) **against the already-authenticated
`request.tenantId`** rather than being the thing that establishes tenant
context in the first place — reject (403) on mismatch, accept and
no-op-confirm on match, and where no selector is supplied at all, proceed
using the token-derived `request.tenantId` alone (this is what makes
kds-web/admin-web's headerless calls work). This is a real behavior change
to a widely-used guard pair — needs a genuine integration test (real guard
chain, not mocked) proving a headerless authenticated request succeeds and
that downstream module/permission guards see the correct tenant.

**[R3] Explicit `@SkipAuth()`/`@SkipTenancy()` behavior matrix, required
(round-3 finding — the reorder alone is not sufficient, several routes
depend on TenancyGuard's OLD selector-establishing behavior for reasons
unrelated to JWT auth):**

- `@SkipTenancy()` present: `TenancyGuard` always no-ops, unaffected by
  this change — unchanged behavior.
- Authenticated tenant route (neither skip decorator, or `@SkipAuth()`
  absent): `JwtAuthGuard` establishes `request.tenantId` from the token;
  `TenancyGuard` only validates a supplied selector against it, per the
  main B.3 text above.
- `@SkipAuth()` **with** `@SkipTenancy()` (e.g. `/sync/events` — verified:
  `SyncDeviceAuthGuard` runs after both skips and derives `request.tenantId`
  from the authenticated device row itself): unaffected, already correctly
  self-contained, no change needed.
- **`@SkipAuth()` WITHOUT `@SkipTenancy()`** — **[R4] resolved, per-route,
  confirmed against actual code (round-4 finding I2 — no longer deferred
  to implementation time):**

  | Route | Current decorators / behavior | Required change |
  |---|---|---|
  | `POST /employees/verify-pin` | `@SkipAuth()` only; handler reads `body.tenantId` to verify employee code + PIN (`employee.controller.ts`) | Add `@SkipTenancy()` — the handler's credential lookup establishes tenant. |
  | `POST /devices/pairing-codes/redeem` | `@SkipAuth()` only; DTO carries no tenant id, service derives it from the pairing-code row (`device.controller.ts`, `device.dto.ts`) | Add `@SkipTenancy()` — mandatory, no other tenant source exists. |
  | `GET /entitlements/current/:tenantId` | `@SkipAuth()` only; handler uses the route param directly (`entitlement.controller.ts`) | Add `@SkipTenancy()` — the param is the public lookup key, not authenticated request context. |
  | `GET /entitlements/trust-keys` | `@SkipAuth()` only; no tenant input at all (`entitlement.controller.ts`) | Add `@SkipTenancy()` — mandatory. |
  | `POST /entitlements/webhooks/subscription` | `@SkipAuth()` only; HMAC signature verification is its actual auth, no tenant selector (`entitlement.controller.ts`) | Add `@SkipTenancy()`; include in the named test matrix. |
  | `POST /sync/events` | Both `@SkipAuth()` + `@SkipTenancy()` already; `SyncDeviceAuthGuard` derives tenant from the authenticated device row (`sync.controller.ts`) | No change — confirmed-safe baseline, unaffected by the reorder. |

  Apply exactly these five `@SkipTenancy()` additions as part of the B.3
  reorder change — do not leave any of them to be discovered at
  implementation time, and include all six routes (five changed + the
  `/sync/events` baseline) in the required test matrix (F).

### B.4 Logout wiring — **[R2] fixed per round-2 finding #6**

Every frontend app's logout action must, in order: (1) call its app's own
proxied `/api/backend/auth/logout` (or central equivalent) with the
in-memory CSRF token, (2) only after that call resolves (204 or a network
failure that's explicitly handled, not swallowed), clear local
user/session state. A logout that only clears local state and never calls
the server route is treated as **not implemented** by this plan's spec —
this was v2's actual gap, name it as a requirement in every app's B-section
task, not an implicit assumption.

### B.5 WS ticket store — **[R2] fixed per round-2 finding #7**

- A **dedicated** Redis client/connection for ticket storage, using the
  existing `REDIS_URL` config value but its **own** connection instance
  and lifecycle — do not reuse or depend on the BullMQ provider's private
  connection (verified: it's not exported/shared, and its
  `maxRetriesPerRequest: null` retry behavior is wrong for a
  fail-fast-on-unavailable requirement anyway).
- Ticket issuance: register the ticket in Redis (e.g. `SET
  ws-ticket:<jti> 1 EX 30`) as part of issuing it — if this Redis write
  fails, the `/auth/ws-ticket` endpoint itself fails (no ticket returned),
  rather than issuing an unregisterable ticket.
- Ticket consumption: atomic `GETDEL ws-ticket:<jti>` (or equivalent single
  round-trip atomic get-and-delete) — a missing key (never existed,
  already consumed, expired, or lost to a Redis restart/eviction) is
  **always** rejected, collapsing several distinct failure modes into one
  safe "reject" outcome rather than trying to distinguish them.
- Redis unavailable at issuance or consumption time, in any `appEnv` other
  than `development`/`test`: fail closed (reject). In-memory fallback
  adapter permitted only for `development`/`test`.

## C. Frontend per-app changes — **[R2] incorporates round-2's app-specific fixes**

Shared rules from v2's B.0 still apply (no token in localStorage/
sessionStorage, `credentials:'include'`, CSRF header on mutations,
single-flight bootstrap barrier per B.1 above). All API calls and the WS
connection target the app's OWN origin's proxied paths (A.1/A.2), never
cloud-api's hostname directly.

### C.1 central-admin-web

- New `GET /central/auth/me` (added to cloud-api, central-auth module).
  **[R2]** Exact response contract, decided now, not deferred: `{ id,
  email, displayName, role, csrfToken }` where `role` is the real enum
  from `centralAdminUsers` schema (`super_admin | support` — verify no
  other values exist at implementation time) — **[R2] drop `permissions:
  ['*']`/`billing` role from the frontend's current fabricated model
  entirely**; if the frontend UI currently branches on a `billing` role or
  a `permissions` array that don't correspond to anything real in the
  schema, that UI logic is a pre-existing bug this plan surfaces — fix the
  UI to branch on the real `role` enum, do not reintroduce a fake
  permissions layer to avoid touching that UI code.
- Auth store bootstraps from this endpoint; a 401 is the sole owner of
  redirect-to-login for this app.
- Logout per B.4.

### C.2 pos-web

- Same `localStorage` removal, `credentials:'include'`, CSRF wiring as v2.
- Bootstrap via existing `/auth/me` — confirm its response is sufficient
  for the frontend to operate without ever having read the raw JWT
  (it already returns `tenantId` per the investigation — verify this
  covers everything pos-web currently derives from decoding its own
  stored token, if it does any such decoding, and stop doing that).
- `wsAuth.ts` (shared with kds-web): connects to the app's own proxied
  `/ws/kds` path (A.2 — **[R4]** corrected, matches the real gateway path,
  not the earlier `/ws` placeholder), fetches a fresh ticket per connection attempt
  (including reconnects) from the app's own proxied
  `/api/backend/auth/ws-ticket`, never reuses a ticket, applies existing
  reconnect backoff uniformly to ticket-fetch and socket failures, guards
  against concurrent reconnect triggers issuing duplicate fetches (extend
  whatever reentrancy guard already exists in the current reconnect logic).
- Logout per B.4. Do not touch `deviceCredential.ts`.

### C.3 kds-web — **[R2] ground truth now established, not deferred**

Verified: KDS's `Login.tsx` currently posts `{username, password}` with a
`mock-token-*` fallback, `endpoints.ts` expects `{token, user}` back — this
does not match cloud-api's real tenant-login contract
(`{tenantId, email, password}` → `{accessToken, expiresIn, employee}`).
This plan fixes that mismatch as part of the same change (it cannot be
deferred further — the cookie migration requires KDS to actually call the
real login endpoint correctly):

- `Login.tsx`/the login form: collect `tenantId` and `email` (not
  `username`), post the real DTO shape to the app's own proxied
  `/api/backend/auth/login`.
- **Remove the `mock-token-*` fallback path entirely** from any
  non-test/non-mock build config — if a mock mode is genuinely needed for
  local dev without a running cloud-api, gate it behind an explicit,
  clearly-named dev-only flag, not a silent fallback in the normal login
  path.
- Auth model changes from `!!token` to "session confirmed via `/auth/me`
  bootstrap," matching pos-web.
- The existing Axios response interceptor in `api/client.ts` (verified
  real, contrary to v2's claim that no owner existed) is the named 401
  teardown/redirect owner — no new one needed, just confirmed and kept.
- Shares `wsAuth.ts` verbatim with pos-web — same C.2 WS-ticket changes,
  no divergent logic.
- **[R3] Service-worker cache exclusion, required (round-3 finding):**
  KDS's Workbox config (`vite.config.ts`) currently runs a `NetworkFirst`
  strategy matching every `/api/` GET request, which would include the new
  same-origin `/api/backend/auth/me` bootstrap call once this ships. A
  service worker can serve its OWN cached response independent of any
  `Cache-Control` header cloud-api sends — B.1's `no-store` header alone
  does not prevent Workbox from caching or replaying a stale bootstrap
  response after logout or during an offline fallback. Fix: add explicit
  Workbox route exclusions (`NetworkOnly`, never entering Cache Storage)
  for every auth-related path — login, MFA, `/auth/me` bootstrap, logout,
  CSRF, WS-ticket. Bump the Workbox cache namespace/version as part of
  this change so any already-cached pre-migration entries are discarded on
  update, and have logout explicitly clear any session-bound cached API
  responses in addition to the auth paths' `NetworkOnly` exclusion. Test:
  bootstrap after logout (must not resurrect the old session from cache),
  and bootstrap while offline (must fail cleanly, not serve a stale
  cached identity).

### C.4 admin-web

- Delete dead `lib/api-client.ts` (re-verify still unused at
  implementation time).
- Real `api/client.ts`: `credentials:'include'`, CSRF header, calls its
  own proxied origin.
- **[R2]** No existing universal 401 owner (confirmed by round-1 audit,
  unchanged in round 2) — this plan adds one: a single wrapper around the
  client's request method (or a Next.js layout-level check, pick whichever
  fits this app's existing structure better) is the sole redirect/teardown
  owner.
- Bootstrap via tenant `/auth/me` (confirm admin-web's login DTO really is
  the tenant shape, not a variant, before assuming).
- Logout per B.4.

## D. owner-mobile — **[R2] one required compatibility fix per round-2 finding #10**

owner-mobile is out of scope for storage/cookie changes, but round 2 found
a real regression risk from B.3's guard-order fix (C above): owner-mobile's
API client always sends a **build-time default** `x-tenant-id` header,
while its login flow supports an explicit tenant override. Once
`TenancyGuard` validates a client-supplied selector against the
token-derived tenant (B.3) and rejects mismatches, a user who logs into a
non-default (override) tenant would have every subsequent request rejected
(default header ≠ actual token tenant).

**[R2] Required fix, in scope despite owner-mobile otherwise being
untouched:** owner-mobile's API client stops sending a build-time-default
`x-tenant-id` unconditionally — source it from the authenticated user's
actual tenant (from the login response / stored session), or stop sending
it at all now that the server derives tenant from the token regardless.
Add a regression test: login with the tenant override, confirm subsequent
requests succeed (not rejected by the new mismatch check).

## E. Deployment / rollout — **[R3] replaced: v2/v3's "proxy first, then cookie code" was not actually a safe sequence**

**[R3] Round-3 finding (Critical, now fixed):** "deploy the proxy, then
ship cookie/CSRF/guard code" is not proxy-first in practice, because every
frontend app hardcodes its API/WS destination at **build time**, and
pos-web/kds-web additionally run auto-updating service workers that can
keep an old bundle active through a deploy. The previously-described
two-step sequence actually bundles the URL migration (start calling the
proxy instead of cloud-api directly), the cookie migration, the guard
reorder, and the WS-ticket migration into one indistinguishable step —
exactly the mixed-version hazard this section exists to avoid.

**Required compatibility-phased sequence, in order — do not collapse or
reorder these phases:**

1. **Deploy and verify proxy infrastructure alone.** Proxy-layer path
   allowlists and identity-header *addition* (A.4), Origin handling, WS
   proxy config (A.2) all live — but no frontend build yet points at the
   proxy's paths, and nothing about auth changes in this phase.
   **[R6] Explicit, per round-6 finding: cloud-api's server-side
   identity-to-route-class enforcement (A.4's "must reject a request with
   no/wrong proxy identity") is NOT yet turned on in this phase** — the
   real central-admin-web frontend still calls cloud-api directly (no
   proxy identity header at all) until phase 2 ships, and turning on
   enforcement now would cut it off. cloud-api may log/observe proxy
   identity headers when present in this phase but must not reject a
   request for lacking one yet.
2. **Deploy frontend builds that call the proxy's paths, with
   authentication UNCHANGED.** Frontends switch their API/WS base URL to
   the proxy's same-origin paths, but still use the existing
   `Authorization: Bearer` header + `localStorage`-read token exactly as
   today, and the existing WS auth (raw token) exactly as today. Confirm
   via telemetry/logs that traffic is genuinely flowing through the
   proxies before proceeding — this phase is the actual "proxy-first"
   step v2/v3 intended, now correctly isolated from any auth change.
   **[R6]** This phase is what makes central-admin-web's traffic
   proxy-identified for the first time — only once this has shipped and
   is confirmed live does phase 3 turn on server-side enforcement.
3. **Deploy a transition version of cloud-api's guards/tokens/session
   endpoints — the FULL backend surface, not a partial subset.** **[R4]
   Fixed per round-4 finding C1/C2** — this phase deploys, live and
   complete: cookie issuance on login/MFA-verify (A.2/B.1 of earlier
   sections), the CSRF mechanism, `/auth/logout` +
   `/central/auth/logout`, `/auth/ws-ticket`, and `GET /central/auth/me`.
   None of this is exercised yet (phase-2 frontends don't call any of it),
   but it must all be live and tested *before* phase 4 ships frontend code
   that depends on it.
   - **[R4]** `Authorization: Bearer` keeps working exactly as today,
     unaffected — this remains true through every phase.
   - Tokens issued from this phase on carry `tokenType: 'access'`
     (mandatory field, per B.2). Verification of a Bearer/cookie access
     token **also** accepts a legacy token with no `tokenType` at all
     (pre-phase-3 tokens still in the wild) as an implicit `'access'`
     token — do not reject untyped tokens yet.
   - **[R4] WS ticket-consuming path, corrected — round-4 finding C1: the
     original wording would reject phase-2 clients.** Phase-2 frontends
     (already deployed, calling the proxy for HTTP but still using their
     existing WS auth) send their current, valid, freshly-issued
     **typed `'access'`** token to the WS handshake — exactly like they
     send an untyped legacy one today, just now typed. **This phase's WS
     path must accept all three token shapes**: a legacy untyped access
     token (oldest clients), a typed `'access'` token (phase-2/3 clients,
     not yet upgraded to fetch tickets), and a typed `'ws-ticket'` (a
     phase-4+ client, none exist yet at this point but the path must
     already handle one correctly). **Rejecting a typed-`'access'`-token
     WS handshake does not happen until phase 6**, once phase 5 confirms
     no unupgraded client remains — the original v4 text's "reject only a
     typed access token on WS" was wrong for this phase specifically and
     is corrected here.
   - **[R6]** This phase is also where cloud-api's identity-to-route-class
     enforcement (A.4) actually turns on — deferred from phase 1, per
     that phase's note, now safe since phase 2 confirmed central-admin-web
     is proxy-identified.
   - **[R5] `POST /auth/login` (and central equivalent) response-contract
     split, corrected — round-5 finding: v5's version broke phase-2
     clients, which already go through a proxy (hence get identified as
     "browser") but still need `accessToken` in the body since they don't
     speak cookies until phase 4.** owner-mobile posts to the exact same
     `/auth/login` route as the browser apps (verified — no separate
     route exists), so distinguishing "browser vs. native" by route
     doesn't work; use A.4's authenticated proxy-identity header as the
     signal for **cookie issuance**, but **decouple that from whether the
     body still carries `accessToken`**:
     - **[R6] Corrected again, round 6: cookie issuance itself must be
       gated, not just the body-token removal** — round 5's fix still
       issued a cookie to every proxy-identified login starting in phase
       3, but phase-2 clients are *already* proxy-identified (they're
       just calling through the proxy for transport, per phase 2) and
       are not cookie-aware — an unsolicited cookie they never asked for
       and have no CSRF/logout handling for is itself a new problem
       (undefined Bearer-vs-cookie precedence, CSRF 403s on their
       header-less mutations, a cookie that outlives their local-only
       logout). **Fix: add a second, explicit signal — a
       `X-Client-Cookie-Capable: 1` header that ONLY phase-4+ frontend
       code sends** (a one-line addition to the phase-4 API client
       change, trivial to add). Cookie issuance requires **both** a valid
       proxy identity **and** this header being present. A phase-2/3
       client (proxy-identified, but not yet updated to send this header)
       triggers **no cookie issuance at all** — it keeps working exactly
       as it does today, Bearer-only, no cookie, no CSRF exposure,
       nothing new to break. The JSON body still includes `accessToken`
       regardless of this header, through phase 5 (per below).
     - **Phase 6 only**: for requests carrying valid proxy identity AND
       the cookie-capable marker (i.e., only real upgraded clients), the
       body's `accessToken`/`token` field (see note below) is **omitted**
       (now safe — phase 5 confirmed no client still reads it). Requests
       without the marker, or with no valid proxy identity at all
       (owner-mobile's direct native call), keep receiving the token in
       the body, unconditionally, forever.
     - **[R6] Field-name correction**: tenant login/PIN-verify returns
       `accessToken` (verified); **central login/MFA-verify returns
       `token`, not `accessToken`** (verified against
       `central-auth.service.ts` and `central-admin-web/api/client.ts` —
       different field name for the central identity space). Apply this
       entire phase-3-through-6 body-field policy to `accessToken` for
       tenant routes and to `token` for central routes **by their own
       real field names** — do not rename central's field to match
       tenant's or vice versa at any point in this rollout.
4. **Deploy the cookie/CSRF/WS-ticket-fetching frontend code**, now that
   phase 3's complete backend surface can accept it, and force a purge of
   any stale service worker cache (C.3's cache-namespace bump) so old
   bundles don't linger. This is the actual auth-mechanism cutover for
   HTTP and cookie issuance; WS clients switch from sending a raw token to
   fetching+sending a ticket in this phase too. The one-time logout
   happens as part of this phase.
5. **Wait out the maximum plausible old-client compatibility window**
   (accounts for the longest-lived cached/offline client — pos-web/kds-web
   PWAs with service workers may retain an old bundle longer than a
   typical web reload cycle; pick a concrete, conservative window and
   state it, e.g. "at least N days" — decide N with the team owning
   deployment cadence, this plan does not invent a number without that
   input), then confirm via logs/metrics that no client is still sending
   an untyped legacy token OR a typed-`'access'`-token WS handshake.
6. **Remove phase 3's remaining backward-compatibility surface**: stop
   accepting an untyped legacy token as implicit `'access'` on any path,
   reject any WS handshake that isn't a properly typed, single-use ticket
   (the typed-`'access'`-on-WS allowance from phase 3 ends here), and
   **[R7]** stop including the token field in the login/MFA-verify
   response body — `accessToken` for tenant routes, `token` for central
   routes — **only** for requests carrying BOTH a valid proxy identity
   AND the `X-Client-Cookie-Capable` marker (the same two-signal test that
   gates cookie issuance from phase 3 onward, per B.1/A above — this
   sentence previously said "proxy identity" alone, which contradicted
   that gate; corrected here). Any request missing either signal —
   including owner-mobile's direct native calls, which never carry either
   — keeps receiving its real token field in the body, unconditionally,
   forever. This is the point where the migration is actually complete
   and irreversible for browser clients. Add to F: a test asserting this
   exact two-signal body-omission matrix (present, capable → omitted;
   present, not capable → included; absent → included).

**Rollback:** each phase above is independently revertible by redeploying
the prior phase's artifacts, EXCEPT phase 6, which is deliberately
one-way (removing backward compatibility is the point) — do not begin
phase 6 until phase 5's wait window has genuinely elapsed and been
verified, since reverting past that point means re-adding compatibility
code, not a clean rollback.

owner-mobile's Bearer tokens are unaffected by phases 1-5 (never touch a
cookie, never read `tokenType` differently until phase 6, which only
removes the *browser* JSON-body reliance, not owner-mobile's). owner-mobile
gets its own required fix regardless of this sequence — see section D.

## F. Tests required — v2's list plus **[R2] round-2 additions**

All of v2's section D list, **plus**:

- Reverse-proxy passthrough: a request through each app's proxy reaches
  cloud-api and the response (including `Set-Cookie`) reaches the browser
  unmodified except for cookie `Domain` scoping.
- Concurrent tenant-app sessions: logging into pos-web, kds-web, and
  admin-web as different employees in the same browser profile — confirm
  each app's session is independent (this is now a structural guarantee
  from A.3, but test it end-to-end anyway, not just by design reasoning).
- Cross-origin isolation: a script running on one app's origin cannot read
  another app's cookies or CSRF token (standard same-origin enforcement —
  a smoke test confirming the proxies didn't accidentally set a shared
  parent-domain cookie is worth the low cost).
- `jti`-bound CSRF: a CSRF value valid for one session's `jti` is rejected
  against a different session.
- Bootstrap single-flight: concurrent bootstrap-triggering mounts result in
  exactly one bootstrap network call.
- `Cache-Control: no-store` present on login/MFA-verify/bootstrap
  responses.
- Guard-order integration test (real chain, not mocked): headerless
  authenticated request succeeds, downstream guards see correct tenant;
  a mismatched client-supplied tenant selector is rejected.
- Logout: every app's logout button/action results in a server-side call
  before local state clears; reload after logout does not re-establish a
  session.
- Redis ticket store: `GETDEL`-based consumption rejects a replayed
  ticket, a never-issued ticket, and a ticket after simulated Redis data
  loss (all collapse to "rejected"); Redis unavailable in non-dev env →
  ticket issuance and consumption both fail closed.
- MFA-pending token: rejected by both the access-token and ws-ticket
  verification paths.
- owner-mobile: tenant-override login regression (D above).
- KDS: real login DTO round-trip test against the actual cloud-api
  contract; confirms no `mock-token-*` path is reachable outside an
  explicit dev-mock flag.
- Central `/me`: response shape matches the real schema-derived role enum;
  no fabricated `permissions`/`billing` value anywhere in the response or
  the frontend's handling of it.

**[R3] additions:**
- Proxy route allowlist (A.4): a tenant-app proxy identity attempting to
  call a `/central/*` path is rejected server-side even if network-reachable;
  the reverse (central identity calling a tenant route) is also rejected.
- `@SkipAuth()`-without-`@SkipTenancy()` matrix (B.3): each named route
  (`/employees/verify-pin`, pairing-code redemption, entitlement
  current-state, `entitlements/trust-keys`, `/sync/events`) behaves
  correctly post-reorder — tested individually, not inferred.
- WS proxy rolling-replacement test (A.2): a client mid-session survives a
  simulated proxy-container replacement by reconnecting with a fresh
  ticket.
- KDS service-worker cache exclusion (C.3): bootstrap after logout does
  not resurrect a cached identity; offline bootstrap fails cleanly.
- Phased rollout (E): phase 3's transition backend genuinely accepts both
  legacy untyped tokens and new typed tokens simultaneously (a test
  matrix, not just narrative confidence) before any frontend change ships.

## G. Verification

`tsc --noEmit` clean in cloud-api and all 4 frontend apps; `eslint` clean
in cloud-api; existing full suites green (re-establish baseline counts at
implementation time). Proxy configs (nginx/Next.js rewrites) validated by
whatever this repo's existing infra-config-validation convention is, if
any — otherwise a manual/documented smoke test is acceptable for this
round (full infra CI is out of scope for this plan).

## H. Out of scope

Keycloak/OIDC, refresh tokens, `deviceCredential.ts`/Site Gateway LAN auth,
owner-mobile's storage mechanism beyond the tenant-header fix (D),
`tables`/`shifts` schema, token revocation for Bearer tokens, full infra-as-code
formalization of the new proxies beyond what's needed to run and test them
(e.g. Terraform modules for the proxy — document the manual/interim
deployment shape, formal IaC is a follow-up).
