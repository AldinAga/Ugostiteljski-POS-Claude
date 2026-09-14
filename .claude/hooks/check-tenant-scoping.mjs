#!/usr/bin/env node
/**
 * PostToolUse(Write|Edit) audit: run the tenant-scoping heuristics that found
 * every defect in docs/superpowers/plans/2026-09-07-post-task-5-roadmap.md.
 *
 * Those heuristics were three greps someone had to think to run. They found a
 * cross-tenant WRITE on the POS hot path, a whole unscoped controller, and a
 * service that mentioned the tenant nowhere at all. Nothing runs them now.
 * This does, on the file that was just written.
 *
 * It WARNS. It never blocks. A hook that blocks legitimate code gets disabled,
 * and then the audit is gone again — which is the failure this file exists to
 * prevent, arriving by a different route.
 *
 * WHY NODE AND NOT A jq PIPELINE: there is no `jq` on this machine. The
 * standard hook examples pipe the payload through it, get an empty string, and
 * exit successfully having checked nothing; the recommended `|| true` wrapper
 * then hides the one visible symptom. An inert guard is worse than no guard,
 * because it also supplies the reassurance. (task-observer observation 0005.)
 *
 * WHAT IT DELIBERATELY DOES NOT CATCH: a handler that reaches the tenant
 * through a helper which then drops it. `AnalyticsController` passes the whole
 * `request` into `buildFilters(query, request)`; following that indirection
 * would mean teaching this file the name of one helper, and the next helper
 * would be invisible again. That gap is closed by the type system instead —
 * after R3 every service method takes a REQUIRED tenantId, so dropping it is a
 * compile error rather than something a regex has to notice. The negative
 * control in check-tenant-scoping.cases.json pins that decision.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';

/** Client-supplied identifiers that scope a query but do not authorize it. */
const SCOPING_IDS = ['locationId', 'areaId', 'tableId', 'warehouseId', 'stationId'];

/**
 * Directories whose controllers legitimately take a tenant id from the client:
 * central-admin and central-auth operate ACROSS tenants by design, so naming a
 * tenant in a route is their whole job.
 */
const CROSS_TENANT_DIRS = ['central-admin/', 'central-auth/'];

/**
 * Services that legitimately never mention a tenant. Each entry is a claim
 * about that file, not a way to quiet the check — a new service added to a
 * tenant-owned module is meant to be flagged.
 */
const TENANT_FREE_SERVICES = new Map([
  ['auth/permission.service.ts', 'permissions are global reference data'],
  ['central-admin/central-crash-report.service.ts', 'central admin is cross-tenant by design'],
  ['central-admin/central-entitlement-key.service.ts', 'central admin is cross-tenant by design'],
  ['central-admin/central-health.service.ts', 'central admin is cross-tenant by design'],
  ['central-admin/central-plan.service.ts', 'plans are global'],
  ['central-auth/central-auth-totp.service.ts', 'central admin is cross-tenant by design'],
  ['central-auth/central-auth.service.ts', 'central admin is cross-tenant by design'],
  ['metrics/metrics.service.ts', 'infrastructure, no tenant rows'],
  ['storage/object-storage.service.ts', 'infrastructure, no tenant rows'],
  ['subscription/plan.service.ts', 'plans are global'],
  ['subscription/subscription-webhook-signature.service.ts', 'crypto, no tenant rows'],
  ['subscription/crypto/ed25519.service.ts', 'crypto, no tenant rows'],
  ['telemetry/crash-report.service.ts', 'anonymous ingest, no authenticated tenant'],
  ['tenant/tenant.service.ts', 'operates ON tenants — the tenant is the row, not a filter'],
]);

/**
 * Replace the contents of comments and string literals with spaces, preserving
 * every byte offset. Structure (parens, braces) is then matched on this copy
 * while identifiers are still read from the original, so a brace inside a
 * comment cannot end a method body and a `{` inside a template literal cannot
 * either.
 */
function stripNoise(src) {
  const out = src.split('');
  const n = src.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i);
      if (j === -1) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const k = src.indexOf('*/', i + 2);
      const j = k === -1 ? n : k + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === c || src[j] === '\n') break;
        j++;
      }
      const end = Math.min(j + 1, n);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '`') {
      // Template literals may embed `${ ... }` holding arbitrary code, including
      // braces. Track that depth so the closing backtick is found correctly.
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (depth === 0 && src[j] === '`') break;
        if (src[j] === '$' && src[j + 1] === '{') {
          depth++;
          j += 2;
          continue;
        }
        if (depth > 0 && src[j] === '}') {
          depth--;
          j++;
          continue;
        }
        j++;
      }
      const end = Math.min(j + 1, n);
      blank(i, end);
      i = end;
      continue;
    }
    i++;
  }
  return out.join('');
}

/** Index just past the balanced closer for the opener at `open`, or -1. */
function matchDelimiter(stripped, open, openCh, closeCh) {
  let depth = 0;
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === openCh) depth++;
    else if (stripped[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function skipWhitespace(stripped, i) {
  while (i < stripped.length && /\s/.test(stripped[i])) i++;
  return i;
}

/** Skip the run of decorators starting at `i`, returning the position after them. */
function skipDecorators(stripped, i) {
  for (;;) {
    i = skipWhitespace(stripped, i);
    if (stripped[i] !== '@') return i;
    i++;
    while (i < stripped.length && /[\w$.]/.test(stripped[i])) i++;
    const after = skipWhitespace(stripped, i);
    if (stripped[after] === '(') {
      const end = matchDelimiter(stripped, after, '(', ')');
      if (end === -1) return -1;
      i = end;
    } else {
      i = after;
    }
  }
}

const HTTP_DECORATOR = /@(?:Get|Post|Put|Patch|Delete|Head|Options|All)\s*\(/g;
const MODIFIER = /^(?:public|private|protected|static|async|readonly)$/;

/**
 * Extract every route handler as { name, params, body }, read from the original
 * source. Returns null when the source does not parse — an unparseable file
 * must report a parse failure, never "no findings": a silent zero is the one
 * answer nobody questions.
 */
function extractHandlers(src) {
  const stripped = stripNoise(src);
  const handlers = [];
  HTTP_DECORATOR.lastIndex = 0;
  let prevEnd = 0;
  let m;
  while ((m = HTTP_DECORATOR.exec(stripped)) !== null) {
    const windowStart = prevEnd;
    let i = skipDecorators(stripped, m.index);
    if (i === -1) return null;
    // Consume modifiers, then the method name.
    let name = null;
    let nameStart = 0;
    for (;;) {
      i = skipWhitespace(stripped, i);
      const start = i;
      while (i < stripped.length && /[\w$]/.test(stripped[i])) i++;
      if (i === start) return null;
      const word = stripped.slice(start, i);
      const after = skipWhitespace(stripped, i);
      if (stripped[after] === '(') {
        name = word;
        nameStart = start;
        i = after;
        break;
      }
      if (!MODIFIER.test(word)) return null;
    }
    const paramsEnd = matchDelimiter(stripped, i, '(', ')');
    if (paramsEnd === -1) return null;
    const params = src.slice(i + 1, paramsEnd - 1);
    const bodyOpen = stripped.indexOf('{', paramsEnd);
    if (bodyOpen === -1) return null;
    const bodyEnd = matchDelimiter(stripped, bodyOpen, '{', '}');
    if (bodyEnd === -1) return null;
    handlers.push({
      name,
      params,
      body: src.slice(bodyOpen, bodyEnd),
      // Everything between the previous handler and this method name: its own
      // decorators, whatever order they were written in. @SkipTenancy can sit
      // either side of @Get, so a window is right where a forward scan is not.
      decorators: src.slice(windowStart, nameStart),
    });
    prevEnd = bodyEnd;
    HTTP_DECORATOR.lastIndex = bodyEnd;
  }
  return handlers;
}

const REQ_PARAM = /@(?:Req|Request)\s*\(\s*\)\s*([A-Za-z_$][\w$]*)/;
const CLIENT_TENANT = /@(?:Query|Param)\s*\(\s*['"]tenantId['"]\s*\)/;
const BARE_TENANT_PARAM = /(^|[\s,])tenantId\s*[?:]/;

/**
 * A whole-object query binding — `@Query() someName: SomeDtoType` — with no
 * destructured field name in the decorator. The scoping id, if any, never
 * appears as a literal string on the handler signature: it lives on the DTO
 * class instead. This is the blind spot logged after payment.controller.ts's
 * listMethods (bound via ListPaymentMethodsDto) slipped past the original
 * audit — caught later by manual review, not by this hook.
 */
const QUERY_DTO_PARAM = /@Query\s*\(\s*\)\s*[A-Za-z_$][\w$]*\s*:\s*([A-Za-z_$][\w$]*)/g;

/**
 * Find `class <className> { ... }` in `src` and return which SCOPING_IDS
 * appear as its own field declarations (`name?:` / `name:`). Returns null
 * when the class itself is not declared in this source at all, so the caller
 * can tell "not this file, try the import" apart from "found it, no fields".
 */
function findClassFieldScopingIds(src, className) {
  const re = new RegExp(`class\\s+${className}\\b[^{]*\\{`);
  const m = re.exec(src);
  if (!m) return null;
  const stripped = stripNoise(src);
  const openIdx = m.index + m[0].length - 1;
  const closeIdx = matchDelimiter(stripped, openIdx, '{', '}');
  if (closeIdx === -1) return [];
  const body = src.slice(openIdx, closeIdx);
  // A required DTO field is often written with TypeScript's definite-assignment
  // assertion (`locationId!: string`), not just `locationId?:` / `locationId:` —
  // ListPaymentsDto.locationId is exactly this shape. All three must match.
  return SCOPING_IDS.filter((id) => new RegExp(`\\b${id}\\s*[!?]?\\s*:`).test(body));
}

/**
 * Resolve which SCOPING_IDS a DTO class carries as fields: first by looking
 * in the controller's own source (some DTOs are declared alongside their
 * controller), then — the common case — by following a local relative
 * import to the file that actually declares the class and reading THAT file.
 * Anything that cannot be resolved (a non-relative import, a missing file, a
 * class this file cannot find) fails open with no ids: this hook only ever
 * warns, so an unresolved DTO must not manufacture a false positive.
 */
function resolveDtoScopingIds(dtoName, filePath, src) {
  const direct = findClassFieldScopingIds(src, dtoName);
  if (direct !== null) return direct;
  if (typeof filePath !== 'string') return [];
  const importRe = new RegExp(
    `import\\s*\\{[^}]*\\b${dtoName}\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`
  );
  const im = importRe.exec(src);
  if (!im || !im[1].startsWith('.')) return [];
  const base = resolvePath(dirname(filePath), im[1]);
  const candidates = [`${base}.ts`, `${base}/index.ts`];
  for (const candidate of candidates) {
    let dtoSrc;
    try {
      dtoSrc = readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }
    const ids = findClassFieldScopingIds(dtoSrc, dtoName);
    if (ids !== null) return ids;
  }
  return [];
}

function auditController(relPath, src, filePath) {
  const handlers = extractHandlers(src);
  if (handlers === null) {
    return {
      parseFailed: true,
      findings: [`${relPath}: could not be parsed, so the scoping audit did NOT run on it.`],
    };
  }
  if (handlers.length === 0) {
    // A controller with no route handlers is possible but unusual enough to say
    // out loud — silence here is indistinguishable from a broken extractor.
    return { parseFailed: false, findings: [], empty: true };
  }
  const crossTenant = CROSS_TENANT_DIRS.some((dir) => relPath.startsWith(dir));
  const findings = [];
  for (const handler of handlers) {
    const req = REQ_PARAM.exec(handler.params);
    // The client value is CHECKED, not trusted, when the body reads the
    // authenticated tenant too — SubscriptionController.getCurrent compares the
    // two and throws. Requiring the comparison's exact shape would be guessing;
    // requiring that the authenticated tenant is read at all is not.
    const authenticatedTenantRead =
      req !== null && new RegExp(`\\b${req[1]}\\.tenantId\\b`).test(handler.body);
    // @SkipTenancy is this codebase's own declaration that a route has no
    // authenticated tenant to read — EntitlementController's Site Gateway
    // endpoint is unauthenticated by design. Honour the existing marker rather
    // than inventing a second way to say the same thing.
    const tenancySkipped = /@SkipTenancy\s*\(/.test(handler.decorators);
    const clientTenant =
      CLIENT_TENANT.test(handler.params) || BARE_TENANT_PARAM.test(handler.params);
    if (clientTenant && !crossTenant && !authenticatedTenantRead && !tenancySkipped) {
      findings.push(
        `${relPath} :: ${handler.name}() takes the TENANT ITSELF from the client. ` +
          'A client-supplied tenant id is not authorization — read request.tenantId, which TenancyGuard establishes.'
      );
      continue;
    }
    const text = handler.params + handler.body;
    const signatureMentioned = SCOPING_IDS.filter((id) => new RegExp(`\\b${id}\\b`).test(text));
    const dtoMentioned = [];
    QUERY_DTO_PARAM.lastIndex = 0;
    let qm;
    while ((qm = QUERY_DTO_PARAM.exec(handler.params)) !== null) {
      for (const id of resolveDtoScopingIds(qm[1], filePath, src)) {
        if (!dtoMentioned.includes(id)) dtoMentioned.push(id);
      }
    }
    const mentioned = [...new Set([...signatureMentioned, ...dtoMentioned])];
    if (mentioned.length === 0) continue;
    const principalUsed = req !== null && new RegExp(`\\b${req[1]}\\b`).test(handler.body);
    if (!principalUsed) {
      findings.push(
        `${relPath} :: ${handler.name}() reads ${mentioned.join(', ')} from the client and never touches ` +
          'the authenticated principal. That is the exact shape of the leaks fixed in R2 and Task 4.'
      );
    }
  }
  return { parseFailed: false, findings };
}

function auditService(relPath, src) {
  if (TENANT_FREE_SERVICES.has(relPath)) return { findings: [] };
  if (/\btenantId\b/.test(src)) return { findings: [] };
  return {
    findings: [
      `${relPath} mentions tenantId NOWHERE. Either it is tenant-owned and unscoped ` +
        '(this is how table.service.ts was found), or it is legitimately tenant-free — in which case ' +
        'add it to TENANT_FREE_SERVICES in .claude/hooks/check-tenant-scoping.mjs with the reason.',
    ],
  };
}

/**
 * The harness that invokes this hook always passes an ABSOLUTE
 * tool_response.filePath/tool_input.file_path (verified by reading the
 * live-fire probe in this repository's history: the same file with a
 * relative path never matched). But the marker used to require a LEADING
 * SLASH before "apps/cloud-api/src/modules/" — which a bare repo-relative
 * path such as "apps/cloud-api/src/modules/x.ts" does not have, since
 * nothing precedes "apps" at all. That made the hook exit 0 with empty
 * output for such a path: not a finding, a silent no-op indistinguishable
 * from a clean result. Reproduced directly before this fix.
 *
 * The marker is now matched at either the START of the (normalized) path or
 * immediately after a "/", so both "apps/cloud-api/src/modules/x.ts" and
 * "D:/repo/apps/cloud-api/src/modules/x.ts" resolve the same file. This is
 * strictly more permissive than before and changes no absolute-path
 * behaviour — every existing case in check-tenant-scoping.cases.json (all
 * absolute) still resolves identically.
 */
function relativeModulePath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const marker = 'apps/cloud-api/src/modules/';
  const m = normalized.match(new RegExp(`(?:^|/)${marker}`));
  if (!m) return null;
  return normalized.slice(m.index + m[0].length);
}

function warn(lines) {
  const message = ['Tenant-scoping audit:', ...lines.map((line) => `  - ${line}`)].join('\n');
  process.stdout.write(
    JSON.stringify({
      systemMessage: message,
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: message },
    })
  );
}

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  // Same reasoning as block-drizzle-generate: an audit that could not read its
  // input says so, rather than exiting 0 and looking like a clean result.
  warn(['could not parse hook input; the tenant-scoping audit did not run for this edit.']);
  process.exit(0);
}

const filePath = payload?.tool_response?.filePath ?? payload?.tool_input?.file_path;
if (typeof filePath !== 'string') process.exit(0);

const relPath = relativeModulePath(filePath);
if (relPath === null || /\.spec\.ts$/.test(relPath)) process.exit(0);

let source;
try {
  source = readFileSync(filePath, 'utf8');
} catch (error) {
  warn([`${relPath} could not be read (${error.code}); the scoping audit did not run on it.`]);
  process.exit(0);
}

let result = null;
if (/\.controller\.ts$/.test(relPath)) result = auditController(relPath, source, filePath);
else if (/\.service\.ts$/.test(relPath)) result = auditService(relPath, source);
if (result === null) process.exit(0);

if (result.empty) {
  warn([`${relPath} is a controller with no route handlers the audit could find — check the extractor.`]);
  process.exit(0);
}
if (result.findings.length === 0) process.exit(0);

warn(result.findings);
