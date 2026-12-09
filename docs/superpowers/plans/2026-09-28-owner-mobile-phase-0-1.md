# Owner Mobile Phase 0 + 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Tools are capitalized: `Read`, `Grep`, `Glob`, `Write`, `Edit`, `Bash`, `PowerShell`, `Skill`. Verify your first tool call succeeds before continuing.

**Goal:** Make owner-mobile shippable (build config, tenant-free login, working push, no fake UI) and add Smene i kasa, a global location switcher and a live dashboard, verified on the local Docker stack through a new `owner-mobile-web` service.

**Architecture:** Four small cloud-api additions (login discovery, two notification events with owner-only recipients, an internal daily-summary route driven by a cloud-worker repeatable job, `GET /owner/live`) plus owner-mobile changes built as pure, vitest-covered modules (`apiErrors`, `pushRegistration`, `locationScope`, `cashSessions`) wired into thin React screens. Verification runs the app as an Expo web export behind the shared nginx SPA proxy on port 13006 and captures phone-size Playwright screenshots.

**Tech Stack:** NestJS 10 + Drizzle (cloud-api, Jest), BullMQ (cloud-worker, Vitest), Expo SDK 51 / React Native 0.74 / React Navigation 7 (owner-mobile, Vitest node), Docker Compose + nginx, Playwright 1.62.

**Spec:** `docs/superpowers/specs/2026-09-28-owner-mobile-phase-0-1-design.md`

## Global Constraints

- Repo root `D:\Claude\Ugostiteljski POS\repo`, branch `master`; quote paths (space in `Ugostiteljski POS`).
- Before cloud-api `jest`/`tsc`: `npm run build --prefix packages/module-registry && npm run build --prefix packages/contracts && npm run build --prefix packages/entitlement-contracts`.
- "It works" verification ONLY on the local Docker stack (`infrastructure/docker`, `docker compose --env-file .env`). NEVER GitHub/CI for checks.
- Never fake success: unconfigured push/job → honest failure with reason (Noop provider, `UnrecoverableError`, HTTP 503). Never report success that did not happen.
- Tenant-scope every query; location ids from the client are not authorization.
- RBAC fail-closed: every new authenticated handler has `@RequirePermission`; `@SkipAuth` routes are outside `require-permission-coverage.spec.ts`.
- Money is integer minor units (`*Minor`); `formatMinor` in the app.
- Serbian user-facing strings (owner-mobile convention: no diacritics), English code comments explaining why.
- Bundle id `rs.ugostiteljski.owner`; `projectId` only from `EXPO_PUBLIC_EAS_PROJECT_ID`, never a placeholder.
- Port `13006` (`OWNER_MOBILE_WEB_PORT`) for `owner-mobile-web`.
- Shared devices: nothing tenant- or employee-specific survives logout (`clearSessionData`).
- No `drizzle-kit generate`; this plan adds no migration.
- Commit trailer on every commit: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not push.

## Review Focus

1. **Wrong password, email present in several tenants** → the same `401 'Invalid email or password'` as an unknown email; no tenant names leak. Test: Task 1 `rejects a wrong password identically whether the email exists in 0 or 3 tenants`.
2. **Unknown email timing** → one argon2 verify still runs against a dummy hash. Test: Task 1 `verifies against the dummy hash when there are no candidates`.
3. **Persisted location id no longer in the tenant's list** (location deleted, or a different owner signs in on the same phone) → scope falls back to "Sve lokacije", never a 404 loop. Test: Task 8 `falls back to all when the stored id is unknown`.
4. **403 that is RBAC, not plan** (e.g. a manager without `owner.dashboard.view`) must NOT be shown as "Nije u vasem paketu"; dependency/central-override 403s MUST be. Test: Task 6 `classifies plan, dependency and override 403s as not_entitled but a permission 403 as forbidden`.
5. **Location in a non-Belgrade timezone across DST** → daily summary fires in that location's 23:00 hour with that location's local date. Test: Task 3 `uses the location timezone including DST`.

---

### Task 1: cloud-api — `POST /auth/login/discover`

**Files:**

- Create: `apps/cloud-api/src/modules/auth/login-discovery.service.ts`
- Create: `apps/cloud-api/src/modules/auth/login-discovery.controller.ts`
- Create: `apps/cloud-api/src/modules/auth/login-discovery.spec.ts`
- Modify: `apps/cloud-api/src/modules/auth/auth.dto.ts` (append DTO)
- Modify: `apps/cloud-api/src/modules/auth/auth.module.ts` (register controller + provider)

**Interfaces:**

- Produces: `POST /api/v1/auth/login/discover` body `{ email: string; password: string; turnstileToken?: string }` → `200 { tenants: { tenantId: string; tenantName: string }[] }` or `401 { message: 'Invalid email or password' }`.
- Produces: `selectVerifiedTenants(candidates, password, verify, dummyHash): Promise<DiscoveredTenant[]>`.

- [ ] **Step 1: Write the failing test**

`apps/cloud-api/src/modules/auth/login-discovery.spec.ts`:

```ts
import { UnauthorizedException } from '@nestjs/common';
import { LoginCandidate, selectVerifiedTenants } from './login-discovery.service';
import { LoginDiscoveryController } from './login-discovery.controller';

const cand = (tenantId: string, tenantName: string, passwordHash: string): LoginCandidate => ({
  tenantId,
  tenantName,
  passwordHash,
});

// verify() stand-in: a hash "matches" when it equals `ok:<password>`.
const verify = jest.fn(async (plain: string, stored: string) => stored === `ok:${plain}`);
const dummy = jest.fn(async () => 'dummy-hash');

beforeEach(() => {
  verify.mockClear();
  dummy.mockClear();
});

describe('selectVerifiedTenants', () => {
  it('returns only tenants whose hash verifies, sorted by name', async () => {
    const out = await selectVerifiedTenants(
      [
        cand('t2', 'Zlatna ribica', 'ok:pw'),
        cand('t1', 'Avlija', 'ok:pw'),
        cand('t3', 'Kafana', 'ok:other'),
      ],
      'pw',
      verify,
      dummy
    );
    expect(out).toEqual([
      { tenantId: 't1', tenantName: 'Avlija' },
      { tenantId: 't2', tenantName: 'Zlatna ribica' },
    ]);
  });

  it('verifies every candidate even after the first match (no early exit)', async () => {
    await selectVerifiedTenants(
      [cand('t1', 'A', 'ok:pw'), cand('t2', 'B', 'ok:pw'), cand('t3', 'C', 'ok:pw')],
      'pw',
      verify,
      dummy
    );
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('verifies against the dummy hash when there are no candidates', async () => {
    const out = await selectVerifiedTenants([], 'pw', verify, dummy);
    expect(out).toEqual([]);
    expect(dummy).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith('pw', 'dummy-hash');
  });
});

describe('LoginDiscoveryController', () => {
  const turnstile: any = { isEnabled: jest.fn(async () => false), verify: jest.fn() };

  async function callWith(candidates: LoginCandidate[], password: string) {
    const discovery: any = {
      discover: (_email: string, pw: string) =>
        selectVerifiedTenants(candidates, pw, verify, dummy),
    };
    const controller = new LoginDiscoveryController(discovery, turnstile);
    return controller.discover(
      { email: 'marko@demo.rs', password } as any,
      { ip: '1.1.1.1' } as any
    );
  }

  it('rejects a wrong password identically whether the email exists in 0 or 3 tenants', async () => {
    const none = await callWith([], 'bad').catch((e) => e);
    const three = await callWith(
      [cand('t1', 'A', 'ok:pw'), cand('t2', 'B', 'ok:pw'), cand('t3', 'C', 'ok:pw')],
      'bad'
    ).catch((e) => e);
    expect(none).toBeInstanceOf(UnauthorizedException);
    expect(three).toBeInstanceOf(UnauthorizedException);
    expect(three.getResponse()).toEqual(none.getResponse());
    expect(JSON.stringify(three.getResponse())).toContain('Invalid email or password');
    expect(JSON.stringify(three.getResponse())).not.toMatch(/"A"|"B"|"C"|t1|t2|t3/);
  });

  it('returns the matching tenants for a correct password', async () => {
    await expect(
      callWith([cand('t1', 'Avlija', 'ok:pw'), cand('t2', 'Bašta', 'ok:x')], 'pw')
    ).resolves.toEqual({ tenants: [{ tenantId: 't1', tenantName: 'Avlija' }] });
  });

  it('enforces Turnstile when the operator enabled it', async () => {
    turnstile.isEnabled.mockResolvedValueOnce(true);
    turnstile.verify.mockResolvedValueOnce(false);
    await expect(callWith([cand('t1', 'A', 'ok:pw')], 'pw')).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run (from `apps/cloud-api`, after the three package builds): `npx jest src/modules/auth/login-discovery.spec.ts`
Expected: FAIL — `Cannot find module './login-discovery.service'`.

- [ ] **Step 3: Implement**

Append to `apps/cloud-api/src/modules/auth/auth.dto.ts` (it already imports `class-validator`; add `IsEmail, MaxLength, MinLength, IsOptional, IsString` to the existing import if missing):

```ts
/**
 * Tenant discovery for apps that cannot know the tenant up front (owner-mobile).
 * Same credential fields as LoginDto minus tenantId.
 */
export class DiscoverTenantsDto {
  @ApiProperty({ example: 'vlasnik@restoran.rs' })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  turnstileToken?: string;
}
```

(If `ApiProperty`/`ApiPropertyOptional` are not yet imported in that file, add `import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';`.)

`apps/cloud-api/src/modules/auth/login-discovery.service.ts`:

```ts
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

export interface LoginCandidate {
  tenantId: string;
  tenantName: string;
  passwordHash: string;
}

export interface DiscoveredTenant {
  tenantId: string;
  tenantName: string;
}

/**
 * Upper bound on how many tenants one email is checked against. Each verify is
 * a full argon2id run (~50 ms, 19 MiB), so without a cap an address present in
 * many tenants would turn one throttled request into seconds of CPU.
 */
export const MAX_DISCOVERY_CANDIDATES = 10;

/**
 * Pure core, exported for the spec. Every candidate is verified (no early
 * exit) and an empty candidate list still costs one verify against a dummy
 * hash, so response time does not reveal how many tenants know this email.
 */
export async function selectVerifiedTenants(
  candidates: LoginCandidate[],
  password: string,
  verify: (plain: string, stored: string) => Promise<boolean>,
  dummyHash: () => Promise<string>
): Promise<DiscoveredTenant[]> {
  if (candidates.length === 0) {
    await verify(password, await dummyHash());
    return [];
  }
  const results = await Promise.all(candidates.map((c) => verify(password, c.passwordHash)));
  return candidates
    .filter((_, i) => results[i])
    .map((c) => ({ tenantId: c.tenantId, tenantName: c.tenantName }))
    .sort((a, b) => a.tenantName.localeCompare(b.tenantName, 'sr'));
}

/**
 * Resolves which tenants an email+password pair can sign in to. This is the
 * one deliberately cross-tenant read in the auth module: it runs before any
 * tenant is known, and it only ever returns a tenant to a caller who has just
 * proved the password for that tenant's employee row.
 */
@Injectable()
export class LoginDiscoveryService {
  private dummy: Promise<string> | null = null;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly passwordHasher: PasswordHasherService
  ) {}

  async discover(email: string, password: string): Promise<DiscoveredTenant[]> {
    // Exact match after trim, same as EmployeeService.findByEmail, so a tenant
    // discovered here is one /auth/login will then accept with the same email.
    const candidates = await this.findCandidates(email.trim());
    return selectVerifiedTenants(
      candidates,
      password,
      (plain, stored) => this.passwordHasher.verify(plain, stored),
      () => this.dummyHash()
    );
  }

  private async findCandidates(email: string): Promise<LoginCandidate[]> {
    const rows = await this.db
      .select({
        tenantId: schema.employees.tenantId,
        tenantName: schema.tenants.name,
        passwordHash: schema.employees.passwordHash,
      })
      .from(schema.employees)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.employees.tenantId))
      .where(
        and(
          eq(schema.employees.email, email),
          eq(schema.employees.isActive, true),
          isNotNull(schema.employees.passwordHash),
          eq(schema.tenants.status, 'active')
        )
      )
      .limit(MAX_DISCOVERY_CANDIDATES);
    return rows.map((r) => ({
      tenantId: r.tenantId,
      tenantName: r.tenantName,
      passwordHash: r.passwordHash as string,
    }));
  }

  /** Hashed once per process: a constant-cost target for unknown emails. */
  private dummyHash(): Promise<string> {
    if (!this.dummy) this.dummy = this.passwordHasher.hash('owner-mobile-discovery-dummy');
    return this.dummy;
  }
}
```

`apps/cloud-api/src/modules/auth/login-discovery.controller.ts`:

```ts
import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { TurnstileService } from '../platform/turnstile.service';
import { DiscoverTenantsDto } from './auth.dto';
import { LoginDiscoveryService } from './login-discovery.service';

/**
 * Separate controller (same `auth` prefix) so AuthController's already long
 * constructor is not touched. Reachable with no prior auth, so it gets the same
 * 5/60s throttle and the same Turnstile gate as POST /auth/login, and the same
 * generic 401 text: a wrong password must look identical whether the email is
 * unknown or present in several tenants.
 */
@ApiTags('auth')
@Controller('auth')
@RequireModule('identity')
export class LoginDiscoveryController {
  constructor(
    private readonly discovery: LoginDiscoveryService,
    private readonly turnstileService: TurnstileService
  ) {}

  @Post('login/discover')
  @ApiOperation({ summary: 'Resolve the tenants an email+password can sign in to' })
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async discover(@Body() body: DiscoverTenantsDto, @Req() request?: Request) {
    if (await this.turnstileService.isEnabled()) {
      const ok = await this.turnstileService.verify(body.turnstileToken, request?.ip);
      if (!ok) throw new UnauthorizedException('Turnstile verifikacija nije uspela.');
    }
    const tenants = await this.discovery.discover(body.email, body.password);
    if (tenants.length === 0) throw new UnauthorizedException('Invalid email or password');
    return { tenants };
  }
}
```

In `auth.module.ts`: add `LoginDiscoveryController` to `controllers` (after `AuthController`) and `LoginDiscoveryService` to `providers`, with imports `import { LoginDiscoveryController } from './login-discovery.controller';` and `import { LoginDiscoveryService } from './login-discovery.service';`. `PasswordHasherService` and `TurnstileService` are already resolvable there (EmployeeService and AuthController use them).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/modules/auth/login-discovery.spec.ts src/common/guards/require-permission-coverage.spec.ts`
Expected: PASS (coverage spec stays green: the new route is `@SkipAuth`).

- [ ] **Step 5: Mutation check**

Edit `selectVerifiedTenants`: delete the line `await verify(password, await dummyHash());`. Run the spec → `verifies against the dummy hash` FAILS. Restore. Then change `.filter((_, i) => results[i])` to `.filter(() => true)` → `rejects a wrong password identically` FAILS. Restore. Run again → PASS.

- [ ] **Step 6: Typecheck and commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo/apps/cloud-api" && npx tsc --noEmit -p tsconfig.json
cd "D:/Claude/Ugostiteljski POS/repo" && git add apps/cloud-api/src/modules/auth/login-discovery.service.ts apps/cloud-api/src/modules/auth/login-discovery.controller.ts apps/cloud-api/src/modules/auth/login-discovery.spec.ts apps/cloud-api/src/modules/auth/auth.dto.ts apps/cloud-api/src/modules/auth/auth.module.ts
git commit -m "Let owner-mobile discover its tenant from email and password" -m "Email is unique per tenant only, so the app cannot know which tenant to send to /auth/login. The discover route verifies the password against every matching tenant (plus a dummy hash when none) and answers with the same generic 401 on failure, so it does not enumerate tenants." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: cloud-api — owner recipients, `guest.request_created`, catalog entries

**Files:**

- Create: `apps/cloud-api/src/modules/notifications/owner-recipients.service.ts`
- Create: `apps/cloud-api/src/modules/notifications/owner-recipients.spec.ts`
- Modify: `apps/cloud-api/src/modules/notifications/notification-rule-engine.service.ts` (append 2 catalog entries to `DEFAULT_RULE_CATALOG`)
- Modify: `apps/cloud-api/src/modules/notifications/notifications.module.ts` (provide + export `OwnerRecipientsService`)
- Modify: `apps/cloud-api/src/modules/guest-requests/guest-requests.service.ts`
- Modify: `apps/cloud-api/src/modules/guest-requests/guest-requests.module.ts` (import `NotificationsModule`)
- Modify: `apps/cloud-api/src/modules/guest-requests/guest-requests.service.spec.ts` (append describe)

**Interfaces:**

- Produces: `OwnerRecipientsService.resolve(tenantId: string): Promise<string[]>` (active employees holding a system `owner`/`admin` role).
- Produces: `isOwnerRoleName(name: string, isSystem: boolean): boolean`.
- Produces: `GuestRequestsService.notifyCreated(tenantId: string, request: GuestRequestView): Promise<void>`.
- Produces: catalog event types `guest.request_created`, `sales.daily_summary` (consumed by Task 3).

- [ ] **Step 1: Write the failing tests**

`apps/cloud-api/src/modules/notifications/owner-recipients.spec.ts`:

```ts
import { isOwnerRoleName } from './owner-recipients.service';
import { DEFAULT_RULE_CATALOG } from './notification-rule-engine.service';

describe('isOwnerRoleName', () => {
  it('matches the same system roles RbacService treats as full access', () => {
    expect(isOwnerRoleName('Owner', true)).toBe(true);
    expect(isOwnerRoleName('admin', true)).toBe(true);
  });
  it('rejects non-system roles that merely share the name, and other roles', () => {
    expect(isOwnerRoleName('Owner', false)).toBe(false);
    expect(isOwnerRoleName('Konobar', true)).toBe(false);
  });
});

describe('owner-mobile catalog entries', () => {
  const byType = (t: string) => DEFAULT_RULE_CATALOG.find((r) => r.eventType === t);
  it('guest.request_created pushes with no cooldown (dedup is per request id)', () => {
    expect(byType('guest.request_created')).toMatchObject({
      channels: ['in_app', 'push'],
      cooldownSeconds: 0,
    });
  });
  it('sales.daily_summary pushes at most once per ~day per dedup key', () => {
    expect(byType('sales.daily_summary')).toMatchObject({
      channels: ['in_app', 'push'],
      cooldownSeconds: 72000,
    });
  });
});
```

Append to `apps/cloud-api/src/modules/guest-requests/guest-requests.service.spec.ts`:

```ts
describe('GuestRequestsService guest.request_created', () => {
  const events: any = { emitCreated: jest.fn(), emitAcknowledged: jest.fn() };
  const view: any = {
    id: 'req-1',
    locationId: 'loc-1',
    tableId: 'table-1',
    tableLabel: 'Sto 5',
    type: 'call_waiter',
    status: 'open',
    createdAt: new Date(),
    acknowledgedAt: null,
    acknowledgedBy: null,
  };

  function dbFor(insertResult: unknown[], existing: unknown[] = []) {
    const tableRow = {
      number: 5,
      name: null,
      tableActive: true,
      areaActive: true,
      locationId: 'loc-1',
    };
    const chain: any = {
      select: jest.fn(() => chain),
      from: jest.fn(() => chain),
      innerJoin: jest.fn(() => chain),
      where: jest.fn(() => chain),
      limit: jest.fn().mockResolvedValueOnce([tableRow]).mockResolvedValueOnce(existing),
      insert: jest.fn(() => chain),
      values: jest.fn(() => chain),
      onConflictDoNothing: jest.fn(() => chain),
      returning: jest.fn().mockResolvedValue(insertResult),
    };
    return chain;
  }

  it('raises the event to owners only, keyed by request id', async () => {
    const notifications: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    const service = new GuestRequestsService(dbFor([]), events, notifications, owners);
    await service.notifyCreated('tenant-1', view);
    expect(notifications.raiseEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        eventType: 'guest.request_created',
        dedupKey: 'guest.request_created:req-1',
        locationId: 'loc-1',
        recipientEmployeeIds: ['emp-owner'],
      })
    );
  });

  it('does not fall back to every employee when the tenant has no owner', async () => {
    const notifications: any = { raiseEvent: jest.fn() };
    const owners: any = { resolve: jest.fn().mockResolvedValue([]) };
    await new GuestRequestsService(dbFor([]), events, notifications, owners).notifyCreated(
      'tenant-1',
      view
    );
    expect(notifications.raiseEvent).not.toHaveBeenCalled();
  });

  it('never fails the guest when the notification pipeline throws', async () => {
    const notifications: any = { raiseEvent: jest.fn().mockRejectedValue(new Error('redis down')) };
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    await expect(
      new GuestRequestsService(dbFor([]), events, notifications, owners).notifyCreated(
        'tenant-1',
        view
      )
    ).resolves.toBeUndefined();
  });

  it('notifies on a fresh insert but not when an open request already existed', async () => {
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    const inserted = {
      id: 'req-9',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      tableId: 'table-1',
      type: 'call_waiter',
      status: 'open',
      createdAt: new Date(),
    };

    const n1: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const s1 = new GuestRequestsService(dbFor([inserted]), events, n1, owners);
    const r1 = await s1.createForTable({
      tenantId: 'tenant-1',
      tableId: 'table-1',
      type: 'call_waiter',
    });
    await new Promise((r) => setImmediate(r));
    expect(r1.created).toBe(true);
    expect(n1.raiseEvent).toHaveBeenCalledTimes(1);

    const n2: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const s2 = new GuestRequestsService(dbFor([], [inserted]), events, n2, owners);
    const r2 = await s2.createForTable({
      tenantId: 'tenant-1',
      tableId: 'table-1',
      type: 'call_waiter',
    });
    await new Promise((r) => setImmediate(r));
    expect(r2.created).toBe(false);
    expect(n2.raiseEvent).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx jest src/modules/notifications/owner-recipients.spec.ts src/modules/guest-requests/guest-requests.service.spec.ts`
Expected: FAIL — module `./owner-recipients.service` not found; `notifyCreated is not a function`.

- [ ] **Step 3: Implement**

`apps/cloud-api/src/modules/notifications/owner-recipients.service.ts`:

```ts
import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';

/**
 * Same predicate RbacService.getEffectivePermissions uses for "full access":
 * a SYSTEM role named owner/admin. A tenant-created role that happens to be
 * called "Owner" is not the owner.
 */
export function isOwnerRoleName(name: string, isSystem: boolean): boolean {
  const n = name.toLowerCase();
  return isSystem && (n === 'owner' || n === 'admin');
}

/**
 * Recipients for owner-facing pushes (guest requests, daily summary). Without
 * an explicit list, dispatch falls back to EVERY active employee — fine for a
 * cash discrepancy, spam for "table 5 called a waiter" on eight phones.
 */
@Injectable()
export class OwnerRecipientsService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>) {}

  async resolve(tenantId: string): Promise<string[]> {
    const rows = await this.db
      .select({
        employeeId: schema.employees.id,
        roleName: schema.roles.name,
        isSystem: schema.roles.isSystem,
      })
      .from(schema.employees)
      .innerJoin(schema.employeeRoles, eq(schema.employeeRoles.employeeId, schema.employees.id))
      .innerJoin(schema.roles, eq(schema.roles.id, schema.employeeRoles.roleId))
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.roles.tenantId, tenantId),
          eq(schema.employees.isActive, true)
        )
      );
    return [
      ...new Set(
        rows.filter((r) => isOwnerRoleName(r.roleName, r.isSystem)).map((r) => r.employeeId)
      ),
    ];
  }
}
```

Append inside `DEFAULT_RULE_CATALOG` (before its closing `];`) in `notification-rule-engine.service.ts`:

```ts
  {
    // Raised per request (dedupKey carries the request id), so no cooldown:
    // two tables calling at once are two pushes, not one.
    ruleKey: 'guest.request_created',
    eventType: 'guest.request_created',
    category: 'guest',
    name: 'Zahtev gosta',
    severity: 'info',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
  },
  {
    // The worker evaluates every 15 minutes during the location's 23:00 hour;
    // the per-day dedupKey plus a 20h cooldown makes that one push per day.
    ruleKey: 'sales.daily_summary',
    eventType: 'sales.daily_summary',
    category: 'sales',
    name: 'Dnevni promet',
    severity: 'info',
    channels: ['in_app', 'push'],
    cooldownSeconds: 72000,
  },
```

`notifications.module.ts`: add `import { OwnerRecipientsService } from './owner-recipients.service';`, add `OwnerRecipientsService` to `providers`, and change exports to `[NotificationsService, NotificationRuleEngineService, OwnerRecipientsService]`.

`guest-requests.module.ts`: add `import { NotificationsModule } from '../notifications/notifications.module';` and `imports: [NotificationsModule],`; change the comment above `@Module` to: `// Imports only NotificationsModule (which imports nothing of ours): KdsModule imports THIS module for the events service, so the dependency still runs one way.`

`guest-requests.service.ts` changes:

1. Imports: `Logger, Optional` added to the `@nestjs/common` import; add
   `import { NotificationsService } from '../notifications/notifications.service';` and
   `import { OwnerRecipientsService } from '../notifications/owner-recipients.service';`.
2. Constructor and logger:

```ts
  private readonly logger = new Logger(GuestRequestsService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly events: GuestRequestsEventsService,
    // Optional so the existing `new GuestRequestsService(db, events)` unit
    // tests keep working; in the Nest container both are always present.
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly ownerRecipients?: OwnerRecipientsService
  ) {}
```

3. In `createForTable`, after `this.events.emitCreated({ tenantId: input.tenantId, request });` add:

```ts
// Fire-and-forget: the guest's tap must not wait on (or fail with) the
// owner push. notifyCreated swallows and logs its own errors.
void this.notifyCreated(input.tenantId, request);
```

4. New method (after `createForTable`):

```ts
  /** Owner push for a newly created guest request. Never throws. */
  async notifyCreated(tenantId: string, request: GuestRequestView): Promise<void> {
    if (!this.notifications || !this.ownerRecipients) return;
    try {
      const recipientEmployeeIds = await this.ownerRecipients.resolve(tenantId);
      // An empty list would make dispatch fall back to every employee.
      if (recipientEmployeeIds.length === 0) return;
      const what = request.type === 'request_bill' ? 'trazi racun' : 'poziva konobara';
      await this.notifications.raiseEvent({
        tenantId,
        eventType: 'guest.request_created',
        dedupKey: `guest.request_created:${request.id}`,
        locationId: request.locationId,
        title: `${request.tableLabel} ${what}`,
        body: `Zahtev gosta: ${request.tableLabel}`,
        payload: { guestRequestId: request.id, tableId: request.tableId, type: request.type },
        recipientEmployeeIds,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to raise guest.request_created for ${request.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
```

- [ ] **Step 4: Run to verify pass**

Run: `npx jest src/modules/notifications src/modules/guest-requests`
Expected: PASS (all existing notification + guest-request specs too).

- [ ] **Step 5: Mutation check**

Remove `if (recipientEmployeeIds.length === 0) return;` → `does not fall back to every employee` FAILS. Restore. Move the `void this.notifyCreated(...)` line into the existing-row branch → `notifies on a fresh insert` FAILS. Restore → PASS.

- [ ] **Step 6: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add apps/cloud-api/src/modules/notifications apps/cloud-api/src/modules/guest-requests
git commit -m "Push new guest requests to owners" -m "Owner-mobile needs a push when a table calls a waiter or asks for the bill. Recipients are the tenant's system owner/admin roles only, because the dispatch default (every active employee) would page the whole floor. The push is fire-and-forget so a notification failure never fails the guest's tap. Also registers the sales.daily_summary rule used by the next change." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Daily revenue summary — cloud-api internal route + cloud-worker job

**Files:**

- Create: `apps/cloud-api/src/modules/owner/daily-summary.ts` (pure helpers)
- Create: `apps/cloud-api/src/modules/owner/owner-digest.service.ts`
- Create: `apps/cloud-api/src/modules/owner/internal-jobs.controller.ts`
- Create: `apps/cloud-api/src/modules/owner/daily-summary.spec.ts`
- Modify: `apps/cloud-api/src/modules/owner/owner.module.ts`
- Create: `apps/cloud-worker/src/jobs/daily-summary.ts`
- Create: `apps/cloud-worker/src/jobs/daily-summary.test.ts`
- Create: `apps/cloud-worker/src/workers/DailySummaryWorker.ts`
- Modify: `apps/cloud-worker/src/config/index.ts` (queue/job names + config)
- Modify: `apps/cloud-worker/src/workers/index.ts` (queue, worker, repeat)
- Modify: `infrastructure/docker/docker-compose.yml`, `infrastructure/docker/.env.example`

**Interfaces:**

- Consumes: `OwnerRecipientsService.resolve`, `NotificationsService.raiseEvent`, event type `sales.daily_summary` (Task 2); `OwnerService.getDashboardStatsForRestaurant(tenantId, locationId): Promise<{ totalRevenue: number; ordersToday: number; ... }>` (existing, revenue in major units).
- Produces: `POST /api/v1/internal/jobs/daily-summary` header `x-internal-job-token` → `200 { raised: number; skipped: number }` | `401` | `503`.
- Produces: `localClock(now: Date, timeZone: string): { hour: number; date: string } | null`, `isDailySummaryDue(now, tz): string | null` (returns local date when due).
- Produces (worker): `runDailySummary(cfg: { apiUrl: string; token: string }, fetchImpl?): Promise<{ raised: number; skipped: number }>`.

- [ ] **Step 1: Write the failing tests**

`apps/cloud-api/src/modules/owner/daily-summary.spec.ts`:

```ts
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { isDailySummaryDue, localClock, tokensMatch } from './daily-summary';
import { InternalJobsController } from './internal-jobs.controller';

describe('isDailySummaryDue', () => {
  it('is due during 23:00-23:59 Belgrade time and returns the local date', () => {
    // 2026-09-28 21:30Z = 23:30 CEST
    expect(isDailySummaryDue(new Date('2026-09-28T21:30:00Z'), 'Europe/Belgrade')).toBe(
      '2026-09-28'
    );
    expect(isDailySummaryDue(new Date('2026-09-28T20:59:00Z'), 'Europe/Belgrade')).toBeNull();
    expect(isDailySummaryDue(new Date('2026-09-28T22:00:00Z'), 'Europe/Belgrade')).toBeNull();
  });

  it('uses the location timezone including DST', () => {
    // New York: 23:10 EST on 2026-11-02 (after DST end) = 04:10Z next day
    expect(isDailySummaryDue(new Date('2026-11-03T04:10:00Z'), 'America/New_York')).toBe(
      '2026-11-02'
    );
    // Same UTC instant in Belgrade is 05:10 -> not due
    expect(isDailySummaryDue(new Date('2026-11-03T04:10:00Z'), 'Europe/Belgrade')).toBeNull();
    // Belgrade winter (CET, UTC+1): 23:05 local = 22:05Z
    expect(isDailySummaryDue(new Date('2026-12-01T22:05:00Z'), 'Europe/Belgrade')).toBe(
      '2026-12-01'
    );
  });

  it('returns null for an invalid timezone instead of throwing', () => {
    expect(localClock(new Date(), 'Not/AZone')).toBeNull();
    expect(isDailySummaryDue(new Date(), 'Not/AZone')).toBeNull();
  });
});

describe('InternalJobsController', () => {
  const digest: any = { raiseDue: jest.fn().mockResolvedValue({ raised: 2, skipped: 1 }) };

  it('refuses with 503 when INTERNAL_JOB_TOKEN is not configured', async () => {
    const c = new InternalJobsController(digest, '');
    await expect(c.dailySummary('anything')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses a wrong or missing token with 401', async () => {
    const c = new InternalJobsController(digest, 'secret-token-123');
    await expect(c.dailySummary('wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.dailySummary(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('runs the digest for the right token', async () => {
    const c = new InternalJobsController(digest, 'secret-token-123');
    await expect(c.dailySummary('secret-token-123')).resolves.toEqual({ raised: 2, skipped: 1 });
  });

  it('compares tokens without throwing on length mismatch', () => {
    expect(tokensMatch('abc', 'abcd')).toBe(false);
    expect(tokensMatch('abcd', 'abcd')).toBe(true);
  });
});
```

`apps/cloud-worker/src/jobs/daily-summary.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { runDailySummary } from './daily-summary.js';

describe('runDailySummary', () => {
  it('fails loudly (unrecoverable) when not configured - never a silent success', async () => {
    await expect(runDailySummary({ apiUrl: '', token: 'x' })).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    await expect(
      runDailySummary({ apiUrl: 'http://cloud-api:3000', token: '' })
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('posts to the internal route with the token header and returns the counts', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ raised: 3, skipped: 0 }), { status: 200 })
    );
    const out = await runDailySummary(
      { apiUrl: 'http://cloud-api:3000', token: 't0k' },
      fetchImpl as any
    );
    expect(out).toEqual({ raised: 3, skipped: 0 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://cloud-api:3000/api/v1/internal/jobs/daily-summary',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-internal-job-token': 't0k' }),
      })
    );
  });

  it('throws (retryable) on a non-2xx answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 }));
    await expect(
      runDailySummary({ apiUrl: 'http://x', token: 't' }, fetchImpl as any)
    ).rejects.toThrow(/503/);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/cloud-api && npx jest src/modules/owner/daily-summary.spec.ts` → FAIL (module not found).
Run: `cd apps/cloud-worker && npx vitest run src/jobs/daily-summary.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement cloud-api**

`apps/cloud-api/src/modules/owner/daily-summary.ts`:

```ts
import { timingSafeEqual } from 'crypto';

/** Local wall-clock hour and YYYY-MM-DD for `now` in `timeZone`; null if the zone is invalid. */
export function localClock(now: Date, timeZone: string): { hour: number; date: string } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return { hour: Number(get('hour')), date: `${get('year')}-${get('month')}-${get('day')}` };
  } catch {
    // A bad locations.timezone must skip that location, not abort the whole run.
    return null;
  }
}

/** The local business date when the 23:00 summary is due for this zone, else null. */
export function isDailySummaryDue(now: Date, timeZone: string): string | null {
  const clock = localClock(now, timeZone);
  return clock && clock.hour === 23 ? clock.date : null;
}

/** Constant-time comparison that tolerates different lengths. */
export function tokensMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
```

`apps/cloud-api/src/modules/owner/owner-digest.service.ts`:

```ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { entitledModuleKeys } from '../subscription/plan-features';
import { NotificationsService } from '../notifications/notifications.service';
import { OwnerRecipientsService } from '../notifications/owner-recipients.service';
import { OwnerService } from './owner.service';
import { isDailySummaryDue } from './daily-summary';

/**
 * Raises `sales.daily_summary` for every location whose local time is in its
 * 23:00 hour. Cross-tenant by nature (it is a job, not a request), but every
 * per-location query below is still scoped by that location's own tenantId.
 * Only tenants whose plan entitles `notifications` are considered: the owner
 * of a Free tenant must not get a Starter feature through the back door.
 * Idempotency comes from the rule engine: per-day dedupKey + 20h cooldown.
 */
@Injectable()
export class OwnerDigestService {
  private readonly logger = new Logger(OwnerDigestService.name);

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly ownerService: OwnerService,
    private readonly notifications: NotificationsService,
    private readonly ownerRecipients: OwnerRecipientsService
  ) {}

  async raiseDue(now: Date = new Date()): Promise<{ raised: number; skipped: number }> {
    const subs = await this.db
      .select({ tenantId: schema.subscriptions.tenantId, features: schema.plans.features })
      .from(schema.subscriptions)
      .innerJoin(schema.plans, eq(schema.plans.id, schema.subscriptions.planId))
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.subscriptions.tenantId))
      .where(
        and(
          inArray(schema.subscriptions.status, ['active', 'trialing']),
          eq(schema.tenants.status, 'active')
        )
      );
    const tenantIds: string[] = [
      ...new Set<string>(
        subs
          .filter((s: any) => entitledModuleKeys(s.features).includes('notifications'))
          .map((s: any) => s.tenantId as string)
      ),
    ];
    if (tenantIds.length === 0) return { raised: 0, skipped: 0 };

    const locations = await this.db
      .select({
        id: schema.locations.id,
        name: schema.locations.name,
        tenantId: schema.locations.tenantId,
        timezone: schema.locations.timezone,
      })
      .from(schema.locations)
      .where(
        and(inArray(schema.locations.tenantId, tenantIds), eq(schema.locations.isActive, true))
      );

    let raised = 0;
    let skipped = 0;
    const recipientsByTenant = new Map<string, string[]>();
    for (const loc of locations) {
      const localDate = isDailySummaryDue(now, loc.timezone);
      if (!localDate) {
        skipped += 1;
        continue;
      }
      try {
        if (!recipientsByTenant.has(loc.tenantId)) {
          recipientsByTenant.set(loc.tenantId, await this.ownerRecipients.resolve(loc.tenantId));
        }
        const recipientEmployeeIds = recipientsByTenant.get(loc.tenantId)!;
        if (recipientEmployeeIds.length === 0) {
          skipped += 1;
          continue;
        }
        const stats = await this.ownerService.getDashboardStatsForRestaurant(loc.tenantId, loc.id);
        const revenue = new Intl.NumberFormat('sr-RS', { maximumFractionDigits: 0 }).format(
          stats.totalRevenue
        );
        await this.notifications.raiseEvent({
          tenantId: loc.tenantId,
          eventType: 'sales.daily_summary',
          dedupKey: `sales.daily_summary:${loc.id}:${localDate}`,
          locationId: loc.id,
          title: `Dnevni promet - ${loc.name}`,
          body: `Promet ${localDate}: ${revenue} RSD, ${stats.ordersToday} porudzbina`,
          payload: { localDate, revenue: stats.totalRevenue, orders: stats.ordersToday },
          recipientEmployeeIds,
        });
        raised += 1;
      } catch (err) {
        skipped += 1;
        this.logger.warn(
          `daily summary for location ${loc.id} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return { raised, skipped };
  }
}
```

Note: `raised` counts evaluations handed to the rule engine; a cooldown-suppressed repeat is still counted there and produces no delivery. The Docker verification (Task 9) checks deliveries, not this counter.

`apps/cloud-api/src/modules/owner/internal-jobs.controller.ts`:

```ts
import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { OwnerDigestService } from './owner-digest.service';
import { tokensMatch } from './daily-summary';

export const INTERNAL_JOB_TOKEN = 'INTERNAL_JOB_TOKEN';

/**
 * Server-to-server trigger for scheduled work. cloud-api has no scheduler, so
 * cloud-worker's repeatable BullMQ job calls this over the compose network.
 * Authenticated by a shared secret, not a tenant principal (hence SkipAuth /
 * SkipTenancy). Unconfigured = 503, so a missing secret is visible as a failed
 * job in the worker, never as a quiet success.
 */
@ApiExcludeController()
@Controller('internal/jobs')
export class InternalJobsController {
  constructor(
    private readonly digest: OwnerDigestService,
    @Optional() @Inject(INTERNAL_JOB_TOKEN) private readonly token: string = ''
  ) {}

  @Post('daily-summary')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  async dailySummary(@Headers('x-internal-job-token') given: string | undefined) {
    if (!this.token) throw new ServiceUnavailableException('Interni poslovi nisu podeseni');
    if (!given || !tokensMatch(given, this.token)) throw new UnauthorizedException();
    return this.digest.raiseDue(new Date());
  }
}
```

`owner.module.ts` becomes:

```ts
@Module({
  imports: [TenantModule, AnalyticsModule, NotificationsModule],
  controllers: [OwnerController, RestaurantsController, InternalJobsController],
  providers: [
    OwnerService,
    OwnerDigestService,
    { provide: INTERNAL_JOB_TOKEN, useFactory: () => process.env.INTERNAL_JOB_TOKEN ?? '' },
  ],
  exports: [OwnerService],
})
export class OwnerModule {}
```

with imports `NotificationsModule` from `'../notifications/notifications.module'`, `OwnerDigestService` from `'./owner-digest.service'`, `InternalJobsController, INTERNAL_JOB_TOKEN` from `'./internal-jobs.controller'` (keep the file's existing imports).

- [ ] **Step 4: Implement cloud-worker**

In `apps/cloud-worker/src/config/index.ts`: add `DAILY_SUMMARY: 'daily-summary',` to `QUEUE_NAMES`, `DAILY_SUMMARY: 'owner:daily-summary',` to `JOB_TYPES`, and at the end:

```ts
/**
 * Scheduled owner digest. cloud-worker only triggers it; cloud-api owns the
 * rule engine and the data. Empty values are allowed at boot so an operator
 * who does not want the digest is not forced to set them - the job then fails
 * loudly on every run instead of pretending to succeed.
 */
export const internalJobsConfig = {
  apiUrl: process.env.CLOUD_API_INTERNAL_URL ?? '',
  token: process.env.INTERNAL_JOB_TOKEN ?? '',
};
```

`apps/cloud-worker/src/jobs/daily-summary.ts`:

```ts
import { UnrecoverableError } from 'bullmq';

export interface DailySummaryResult {
  raised: number;
  skipped: number;
}

export async function runDailySummary(
  cfg: { apiUrl: string; token: string },
  fetchImpl: typeof fetch = fetch
): Promise<DailySummaryResult> {
  if (!cfg.apiUrl || !cfg.token) {
    // Unrecoverable: retrying cannot fix missing configuration.
    throw new UnrecoverableError(
      `daily summary not configured: ${!cfg.apiUrl ? 'CLOUD_API_INTERNAL_URL' : 'INTERNAL_JOB_TOKEN'} is empty`
    );
  }
  const res = await fetchImpl(
    `${cfg.apiUrl.replace(/\/$/, '')}/api/v1/internal/jobs/daily-summary`,
    {
      method: 'POST',
      headers: { 'x-internal-job-token': cfg.token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(60_000),
    }
  );
  if (!res.ok) {
    throw new Error(`daily summary trigger failed: HTTP ${res.status}`);
  }
  return (await res.json()) as DailySummaryResult;
}
```

`apps/cloud-worker/src/workers/DailySummaryWorker.ts`:

```ts
import { JobProcessor } from '../queue/processor.js';
import { JOB_TYPES, QUEUE_NAMES, internalJobsConfig } from '../config/index.js';
import { runDailySummary, type DailySummaryResult } from '../jobs/daily-summary.js';
import type { JobMetadata } from '../types/jobs.js';

export type DailySummaryPayload = Record<string, never>;

/** Thin adapter: the repeat schedule lives in workers/index.ts. */
export class DailySummaryWorker extends JobProcessor<DailySummaryPayload, DailySummaryResult> {
  readonly queueName = QUEUE_NAMES.DAILY_SUMMARY;
  readonly jobType = JOB_TYPES.DAILY_SUMMARY;

  async process(
    _payload: DailySummaryPayload,
    _metadata: JobMetadata
  ): Promise<DailySummaryResult> {
    return runDailySummary(internalJobsConfig);
  }
}
```

In `apps/cloud-worker/src/workers/index.ts`:

- import `import { DailySummaryWorker, type DailySummaryPayload } from './DailySummaryWorker.js';` and `export * from './DailySummaryWorker.js';`
- after `crashReportPruneQueue`: `const dailySummaryQueue = createQueue<JobData<DailySummaryPayload>>(QUEUE_NAMES.DAILY_SUMMARY);`, add it to `queues` and `byName` (`[QUEUE_NAMES.DAILY_SUMMARY]: dailySummaryQueue`).
- worker: `const dailySummaryWorker = createWorker(QUEUE_NAMES.DAILY_SUMMARY, new DailySummaryWorker());`, add to `workers`.
- after the crash-report prune `try/catch`, before `return`:

```ts
// Every 15 minutes; OwnerDigestService decides per location whether it is
// that location's 23:00 hour. Awaited for the same reason as the prune
// schedule: a failed registration must crash-loop, not silently disable it.
const dailySummaryJob: JobData<DailySummaryPayload> = {
  type: JOB_TYPES.DAILY_SUMMARY,
  payload: {},
  metadata: createJobMetadata(),
};
try {
  await dailySummaryQueue.add(JOB_TYPES.DAILY_SUMMARY, dailySummaryJob, {
    repeat: { pattern: '*/15 * * * *' },
    jobId: 'owner-daily-summary',
  });
} catch (error) {
  logger.error({ error }, 'Failed to register the owner daily-summary schedule');
  throw error;
}
```

`infrastructure/docker/docker-compose.yml`: in `cloud-api.environment` add

```yaml
# Shared secret for cloud-worker -> cloud-api scheduled triggers
# (POST /internal/jobs/*). Empty = those routes answer 503.
INTERNAL_JOB_TOKEN: ${INTERNAL_JOB_TOKEN:-}
```

and in `cloud-worker.environment`:

```yaml
# Daily owner summary trigger. Empty values make the job fail loudly
# (UnrecoverableError) rather than report a run that did nothing.
CLOUD_API_INTERNAL_URL: http://cloud-api:3000
INTERNAL_JOB_TOKEN: ${INTERNAL_JOB_TOKEN:-}
```

`infrastructure/docker/.env.example`: append

```
# Shared secret for cloud-worker -> cloud-api scheduled jobs (owner daily summary).
# Generate: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
INTERNAL_JOB_TOKEN=
```

and in your local `infrastructure/docker/.env` set a generated value (the file is gitignored; do not commit it).

- [ ] **Step 5: Run tests**

Run: `cd apps/cloud-api && npx jest src/modules/owner src/common/guards/require-permission-coverage.spec.ts` → PASS.
Run: `cd apps/cloud-worker && npx vitest run src/jobs/daily-summary.test.ts && npx tsc --noEmit` → PASS.

- [ ] **Step 6: Mutation check**

In `isDailySummaryDue` change `clock.hour === 23` to `clock.hour === 23 || true` → the Belgrade `20:59Z` expectation FAILS. Restore. In `localClock` replace `timeZone,` with `timeZone: 'Europe/Belgrade',` → `uses the location timezone including DST` FAILS. Restore. In `runDailySummary` delete the `if (!cfg.apiUrl || !cfg.token)` block → `fails loudly` FAILS. Restore → PASS.

- [ ] **Step 7: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add apps/cloud-api/src/modules/owner apps/cloud-worker/src infrastructure/docker/docker-compose.yml infrastructure/docker/.env.example
git commit -m "Send owners a daily revenue summary at 23:00 location time" -m "cloud-api has no scheduler, so cloud-worker triggers an internal route every 15 minutes and cloud-api raises sales.daily_summary for locations in their local 23:00 hour, through the existing rule engine and push pipeline. Missing configuration fails the job loudly (503 / UnrecoverableError) instead of reporting a run that did nothing." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: cloud-api — `GET /owner/live`

**Files:**

- Create: `apps/cloud-api/src/modules/owner/owner-live.service.ts`
- Create: `apps/cloud-api/src/modules/owner/owner-live.spec.ts`
- Modify: `apps/cloud-api/src/modules/owner/owner.controller.ts`, `owner.dto.ts`, `owner.module.ts`

**Interfaces:**

- Produces: `GET /api/v1/owner/live?locationId=<uuid?>` → `OwnerLiveView = { generatedAt: string; locations: { locationId: string; locationName: string; openTables: number; openGuestRequests: number }[]; totals: { openTables: number; openGuestRequests: number } }`.
- Produces: `summarizeLive(locations, tableCounts, requestCounts, generatedAt): OwnerLiveView`.

- [ ] **Step 1: Failing test** — `owner-live.spec.ts`:

```ts
import { NotFoundException } from '@nestjs/common';
import { OwnerLiveService, summarizeLive } from './owner-live.service';

describe('summarizeLive', () => {
  it('fills zero for locations with nothing open and totals the rest', () => {
    const out = summarizeLive(
      [
        { id: 'a', name: 'Centar' },
        { id: 'b', name: 'Novi Beograd' },
      ],
      [{ locationId: 'a', n: 3 }],
      [
        { locationId: 'a', n: 1 },
        { locationId: 'b', n: 2 },
      ],
      '2026-09-28T10:00:00.000Z'
    );
    expect(out.locations).toEqual([
      { locationId: 'a', locationName: 'Centar', openTables: 3, openGuestRequests: 1 },
      { locationId: 'b', locationName: 'Novi Beograd', openTables: 0, openGuestRequests: 2 },
    ]);
    expect(out.totals).toEqual({ openTables: 3, openGuestRequests: 3 });
  });

  it('ignores counts for locations outside the tenant list', () => {
    const out = summarizeLive([{ id: 'a', name: 'A' }], [{ locationId: 'zzz', n: 9 }], [], 'x');
    expect(out.totals.openTables).toBe(0);
  });
});

describe('OwnerLiveService.getLive', () => {
  it('404s a locationId that is not one of the caller tenant locations', async () => {
    const locationService: any = {
      findByTenant: jest.fn().mockResolvedValue([{ id: 'a', name: 'A' }]),
    };
    const service = new OwnerLiveService({} as any, locationService);
    await expect(service.getLive('tenant-1', 'b')).rejects.toBeInstanceOf(NotFoundException);
  });
});
```

- [ ] **Step 2: Run** `npx jest src/modules/owner/owner-live.spec.ts` → FAIL (module not found).

- [ ] **Step 3: Implement** `owner-live.service.ts`:

```ts
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, countDistinct, eq, inArray, isNotNull } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { LocationService } from '../tenant/location.service';

export interface OwnerLiveLocation {
  locationId: string;
  locationName: string;
  openTables: number;
  openGuestRequests: number;
}
export interface OwnerLiveView {
  generatedAt: string;
  locations: OwnerLiveLocation[];
  totals: { openTables: number; openGuestRequests: number };
}

/** An order still occupying its table (not closed/voided/cancelled/draft). */
const OPEN_ORDER_STATUSES = ['open', 'sent', 'in_progress', 'ready', 'served'] as const;

export function summarizeLive(
  locations: { id: string; name: string }[],
  tableCounts: { locationId: string; n: number }[],
  requestCounts: { locationId: string; n: number }[],
  generatedAt: string
): OwnerLiveView {
  const t = new Map(tableCounts.map((r) => [r.locationId, Number(r.n)]));
  const g = new Map(requestCounts.map((r) => [r.locationId, Number(r.n)]));
  const rows = locations.map((l) => ({
    locationId: l.id,
    locationName: l.name,
    openTables: t.get(l.id) ?? 0,
    openGuestRequests: g.get(l.id) ?? 0,
  }));
  return {
    generatedAt,
    locations: rows,
    totals: {
      openTables: rows.reduce((s, r) => s + r.openTables, 0),
      openGuestRequests: rows.reduce((s, r) => s + r.openGuestRequests, 0),
    },
  };
}

/**
 * Read-only "right now" counters for the owner dashboard. The location list
 * comes from the caller's tenant; a client-supplied locationId only narrows
 * that list and is rejected when it is not in it.
 */
@Injectable()
export class OwnerLiveService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly locationService: LocationService
  ) {}

  async getLive(tenantId: string, locationId?: string): Promise<OwnerLiveView> {
    const all: { id: string; name: string }[] = await this.locationService.findByTenant(tenantId);
    const scope = locationId ? all.filter((l) => l.id === locationId) : all;
    if (locationId && scope.length === 0) throw new NotFoundException('Lokacija nije pronadjena');
    const ids = scope.map((l) => l.id);
    if (ids.length === 0) return summarizeLive([], [], [], new Date().toISOString());

    const tableCounts = await this.db
      .select({ locationId: schema.orders.locationId, n: countDistinct(schema.orders.tableId) })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, tenantId),
          inArray(schema.orders.locationId, ids),
          inArray(schema.orders.status, [...OPEN_ORDER_STATUSES]),
          isNotNull(schema.orders.tableId)
        )
      )
      .groupBy(schema.orders.locationId);

    const requestCounts = await this.db
      .select({ locationId: schema.guestRequests.locationId, n: count() })
      .from(schema.guestRequests)
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          inArray(schema.guestRequests.locationId, ids),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .groupBy(schema.guestRequests.locationId);

    return summarizeLive(scope, tableCounts, requestCounts, new Date().toISOString());
  }
}
```

Before writing, confirm the two names this file assumes with `Grep`: `LocationService` path (`Grep "export class LocationService" apps/cloud-api/src/modules`) and `findByTenant` (OwnerService already calls it — `owner.service.ts`); and that `orders` has `locationId`/`tenantId` columns (`Grep "locationId: uuid\('location_id'\)" schema/index.ts` near line 866). Use the exact import path `OwnerService` uses for `LocationService`.

`owner.dto.ts` append:

```ts
export class OwnerLiveQueryDto {
  @ApiPropertyOptional({ description: 'Ogranici na jednu lokaciju tenant-a' })
  @IsOptional()
  @IsUUID()
  locationId?: string;
}
```

(add `IsOptional, IsUUID` / `ApiPropertyOptional` imports if absent).

`owner.controller.ts`: inject `private readonly ownerLive: OwnerLiveService` as a second constructor param and add:

```ts
  @Get('live')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({ summary: 'Zauzeti stolovi i otvoreni zahtevi gostiju, sada' })
  async getLive(@Query() query: OwnerLiveQueryDto, @Req() request: any) {
    return this.ownerLive.getLive(request.tenantId, query.locationId);
  }
```

`owner.module.ts`: add `OwnerLiveService` to `providers`.

- [ ] **Step 4: Run** `npx jest src/modules/owner src/common/guards/require-permission-coverage.spec.ts && npx tsc --noEmit -p tsconfig.json` → PASS. The `check-tenant-scoping` hook must stay silent (handler reads `locationId` but also `request.tenantId`).

- [ ] **Step 5: Mutation** — delete `if (locationId && scope.length === 0) throw ...` → the 404 test FAILS. Restore → PASS.

- [ ] **Step 6: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add apps/cloud-api/src/modules/owner
git commit -m "Add GET /owner/live for occupied tables and open guest requests" -m "The owner dashboard needs read-only live counters per location. Counts are tenant-scoped and a client locationId outside the tenant is a 404, not a filter over someone else's data." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: owner-mobile — build config, dependency cleanup, fake UI removal

**Files:**

- Delete: `apps/owner-mobile/app.json`; Create: `apps/owner-mobile/app.config.ts`
- Create: `apps/owner-mobile/eas.json`
- Create: `apps/owner-mobile/src/buildConfig.test.ts`
- Modify: `apps/owner-mobile/package.json`, `apps/owner-mobile/.env.example`
- Modify: `apps/owner-mobile/src/screens/ProfileScreen.tsx`, `SettingsScreen.tsx`
- Modify: `apps/owner-mobile/src/api/dashboardApi.ts`, `restaurantsApi.ts`, `authApi.ts` (comment only here)

**Interfaces:**

- Produces: `app.config.ts` default export `(ctx) => ExpoConfig`; env `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_EAS_PROJECT_ID`.
- Produces: `SettingsScreen` without biometrics/push-switch/language; a `PushStatusRow` slot filled in Task 7.

- [ ] **Step 1: Failing test** — `src/buildConfig.test.ts`:

```ts
import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..');

describe('eas.json', () => {
  const eas = JSON.parse(readFileSync(join(root, 'eas.json'), 'utf8'));
  it('has development, preview and production profiles', () => {
    expect(Object.keys(eas.build).sort()).toEqual(['development', 'preview', 'production']);
  });
  it('preview is an internal APK / internal iOS build', () => {
    expect(eas.build.preview.distribution).toBe('internal');
    expect(eas.build.preview.android.buildType).toBe('apk');
  });
  it('production builds a store app bundle', () => {
    expect(eas.build.production.android.buildType).toBe('app-bundle');
  });
});

describe('app.config.ts', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  async function load() {
    const mod = await import('../app.config');
    return mod.default({ config: {} } as any);
  }

  it('uses the real bundle id on both platforms', async () => {
    const cfg = await load();
    expect(cfg.ios?.bundleIdentifier).toBe('rs.ugostiteljski.owner');
    expect(cfg.android?.package).toBe('rs.ugostiteljski.owner');
  });

  it('omits eas.projectId when EXPO_PUBLIC_EAS_PROJECT_ID is unset (no placeholder)', async () => {
    delete process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
    const cfg = await load();
    expect(cfg.extra?.eas).toBeUndefined();
    expect(JSON.stringify(cfg)).not.toContain('your-project-id-here');
  });

  it('takes projectId from env when set', async () => {
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID = '11111111-2222-3333-4444-555555555555';
    const cfg = await load();
    expect(cfg.extra?.eas?.projectId).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('does not depend on the unused ui-mobile package', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies['@ugostiteljski/ui-mobile']).toBeUndefined();
  });
});
```

Update `vitest.config.ts` include to `['src/**/*.test.ts']` (unchanged — the test lives under `src/`).

- [ ] **Step 2: Run** `cd apps/owner-mobile && npx vitest run src/buildConfig.test.ts` → FAIL (`eas.json` missing).

- [ ] **Step 3: Implement**

`apps/owner-mobile/app.config.ts` (replaces `app.json`; `git rm app.json`):

```ts
import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Dynamic config so build-specific values come from the environment, never a
 * committed placeholder. EXPO_PUBLIC_EAS_PROJECT_ID is created with the Expo
 * account (`eas init`); until then extra.eas is omitted and push registration
 * reports "EAS projectId nije podesen" instead of requesting a token that
 * could never be delivered.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  return {
    ...config,
    name: 'Ugostiteljski POS - Vlasnik',
    slug: 'ugostiteljski-pos-owner',
    version: '0.1.0',
    orientation: 'portrait',
    icon: './assets/icon.png',
    userInterfaceStyle: 'automatic',
    scheme: 'pos-owner',
    splash: { image: './assets/splash.png', resizeMode: 'contain', backgroundColor: '#1a1a2e' },
    assetBundlePatterns: ['**/*'],
    platforms: ['ios', 'android', 'web'],
    ios: {
      supportsTablet: true,
      bundleIdentifier: 'rs.ugostiteljski.owner',
      infoPlist: { UIBackgroundModes: ['remote-notification'] },
    },
    android: {
      package: 'rs.ugostiteljski.owner',
      adaptiveIcon: { foregroundImage: './assets/adaptive-icon.png', backgroundColor: '#1a1a2e' },
      permissions: ['NOTIFICATIONS'],
    },
    web: { bundler: 'metro', output: 'single', favicon: './assets/icon.png' },
    plugins: [
      'expo-secure-store',
      ['expo-notifications', { icon: './assets/notification-icon.png', color: '#1a1a2e' }],
    ],
    extra: {
      apiUrl: process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000/api/v1',
      ...(projectId ? { eas: { projectId } } : {}),
    },
  };
};
```

`apps/owner-mobile/eas.json`:

```json
{
  "cli": { "version": ">= 12.0.0", "appVersionSource": "remote" },
  "build": {
    "development": {
      "developmentClient": true,
      "distribution": "internal",
      "env": { "EXPO_PUBLIC_API_URL": "http://10.0.2.2:13000/api/v1" }
    },
    "preview": {
      "distribution": "internal",
      "android": { "buildType": "apk" },
      "ios": { "simulator": false },
      "env": { "EXPO_PUBLIC_API_URL": "https://api.ugostiteljskipos.com/api/v1" }
    },
    "production": {
      "autoIncrement": true,
      "android": { "buildType": "app-bundle" },
      "env": { "EXPO_PUBLIC_API_URL": "https://api.ugostiteljskipos.com/api/v1" }
    }
  },
  "submit": { "production": {} }
}
```

`package.json`: remove the `"@ugostiteljski/ui-mobile": "workspace:*",` line; add scripts `"export:web": "expo export --platform web --output-dir dist-web"`; add dependencies at the SDK-51 pins:

```bash
cd "D:/Claude/Ugostiteljski POS/repo/apps/owner-mobile" && npx expo install react-native-web react-dom @expo/metro-runtime
```

Expected pins: `react-native-web ~0.19.x`, `react-dom 18.2.0`, `@expo/metro-runtime ~3.2.x`. This needs network access (not in the offline store). If it fails, STOP and report "web export dependencies could not be installed offline" — do not vendor them. Then `pnpm install` at the repo root (no `--force`).

`.env.example`: replace the "Tenant Configuration" block and the fake push keys with:

```
# Build-specific values (read by app.config.ts)
EXPO_PUBLIC_API_URL=http://localhost:13000/api/v1
# Created by `eas init` once an Expo account exists. Leave empty until then:
# push registration will then report "EAS projectId nije podesen".
EXPO_PUBLIC_EAS_PROJECT_ID=
```

(remove `EXPO_PUBLIC_DEFAULT_TENANT_ID`, `EXPO_PUSH_TOKEN`, `FCM_SENDER_ID`, feature flags that nothing reads.)

`ProfileScreen.tsx`: delete `showComingSoon`, the `menuItems` array and the whole `menuCard` `<View>` that maps it; remove the now-unused `Ionicons` import only if nothing else in the file uses it (check with `Grep "Ionicons" ProfileScreen.tsx`). Replace `{user?.email || 'email@example.com'}` with `{user?.email ?? ''}`. Keep the logout button.

`SettingsScreen.tsx`: delete the `Obavestenja`, `Bezbednost` and `Jezik` sections, the `notificationsEnabled`/`biometricsEnabled`/`language` state, `showComingSoon`, and the `Switch`… keep the `Switch` import (theme toggle). Insert in place of the Obavestenja section:

```tsx
<View style={styles.section}>
  <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>Obavestenja</Text>
  <View
    style={[
      styles.card,
      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
    ]}
  >
    <PushStatusRow />
  </View>
</View>
```

and for now create `src/components/PushStatusRow.tsx`:

```tsx
import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../stores/ThemeContext';

/** Read-only push status; Task 7 feeds it the real registration result. */
export function PushStatusRow({ label = 'Proverava se...' }: { label?: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.row} accessible accessibilityLabel={`Push obavestenja: ${label}`}>
      <Text style={[styles.title, { color: theme.colors.text }]}>Push obavestenja</Text>
      <Text style={[styles.value, { color: theme.colors.textSecondary }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { padding: 16, gap: 4 },
  title: { fontSize: 16, fontWeight: '500' },
  value: { fontSize: 13, lineHeight: 18 },
});
```

Export it from `src/components/index.ts`: `export { PushStatusRow } from './PushStatusRow';`. Import in Settings: `import { PushStatusRow } from '../components/PushStatusRow';`. Change `import React, { useState } from 'react';` to `import React from 'react';`.

`dashboardApi.ts`: replace the file body with:

```ts
import { apiClient } from './client';
import { DashboardStats, RestaurantListItem } from '../types';

export interface ActivityItem {
  id: string;
  type: 'order' | 'payment' | 'alert' | 'review';
  title: string;
  description: string;
  timestamp: string;
  restaurantId?: string;
}

/** Mirrors LocationMetricsView in apps/cloud-api/src/modules/owner/owner.service.ts. */
export interface LocationMetrics {
  locationId: string;
  locationName: string;
  revenue: number;
  orderCount: number;
  averageTicket: number;
  revenueChangePct: string;
}

export interface OwnerDashboardResponse {
  stats: DashboardStats;
  restaurants: RestaurantListItem[];
  recentActivity: ActivityItem[];
  byLocation: LocationMetrics[];
}

/** Mirrors OwnerLiveView (GET /owner/live). */
export interface OwnerLiveResponse {
  generatedAt: string;
  locations: Array<{
    locationId: string;
    locationName: string;
    openTables: number;
    openGuestRequests: number;
  }>;
  totals: { openTables: number; openGuestRequests: number };
}

/**
 * No mock fallback: a failing call surfaces as an error (or the last good
 * snapshot via useResource), the same as every other API module here.
 */
export const dashboardApi = {
  getOwnerDashboard: () => apiClient.get<OwnerDashboardResponse>('/owner/dashboard'),
  getLive: (locationId?: string) =>
    apiClient.get<OwnerLiveResponse>('/owner/live', { params: locationId ? { locationId } : {} }),
};

export default dashboardApi;
```

`restaurantsApi.ts`: remove the `__DEV__` `MOCK_RESTAURANTS` fallback in `list` (let the error propagate) and delete `get`, `getDashboardStats`, `getTodayRevenue` and `MOCK_RESTAURANTS`. `Grep "restaurantsApi\.(get|getDashboardStats|getTodayRevenue)\b" apps/owner-mobile/src` must return nothing first.

`authApi.ts` logout comment → replace the two sentences claiming no `/auth/logout` exists with: `cloud-api's POST /auth/logout exists but is the cookie-session logout (CSRF-checked, SkipAuth) for the web apps; it cannot revoke this app's bearer token, so logout here stays local.`

- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit && npx eslint src/ --ext .ts,.tsx` → all PASS (existing 248 tests + new).

- [ ] **Step 5: Mutation** — put `"your-project-id-here"` back as a fallback in `app.config.ts` (`projectId ?? 'your-project-id-here'`) → the "omits eas.projectId" test FAILS. Restore → PASS.

- [ ] **Step 6: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add -A apps/owner-mobile pnpm-lock.yaml
git commit -m "Give owner-mobile a real build config and drop fake UI" -m "eas build could not run (no eas.json, placeholder projectId, com.* bundle id). app.config.ts now reads projectId from env and uses rs.ugostiteljski.owner. The biometrics toggle, local push switch, language stub and five coming-soon profile items implied features that do not exist and are removed, as are the dev-only mock fallbacks and the unused ui-mobile dependency. Web deps are added for the Docker web export." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: owner-mobile — API error classes, entitlement-aware screens, tenant discovery login

**Files:**

- Create: `apps/owner-mobile/src/api/apiErrors.ts`, `apiErrors.test.ts`
- Modify: `apps/owner-mobile/src/utils/resourceRun.ts`, `resourceRun.test.ts` (append), `src/hooks/useResource.ts`
- Modify: `apps/owner-mobile/src/components/ScreenState.tsx` (add `NotEntitledState`), `components/index.ts`
- Modify: `apps/owner-mobile/src/api/authApi.ts`, `authApi.test.ts`, `src/utils/config.ts`
- Create: `apps/owner-mobile/src/screens/TenantPickerScreen.tsx`
- Modify: `apps/owner-mobile/src/stores/AuthContext.tsx`, `src/screens/LoginScreen.tsx`, `src/navigation/AuthNavigator.tsx`, `src/types/index.ts`
- Modify: every data screen's not-entitled branch: `DashboardScreen`, `ReportsScreen`, `AlertsScreen`, `InventoryScreen`, `RestaurantsScreen`

**Interfaces:**

- Produces: `type ApiErrorKind = 'not_entitled' | 'forbidden' | 'unauthorized' | 'offline' | 'server' | 'unknown'`; `classifyApiError(err: unknown): ApiErrorKind`.
- Produces: `useResource` result gains `notEntitled: boolean`; `ResourceSink` gains optional `setNotEntitled?(v: boolean)`.
- Produces: `authApi.discoverTenants({email,password}): Promise<DiscoveredTenant[]>`; `authApi.login({email,password,tenantId})` (tenantId now required).
- Produces: `AuthContext.login(email, password): Promise<{ pickTenant: DiscoveredTenant[] } | void>`, `AuthContext.loginToTenant(tenantId: string): Promise<void>`, `AuthContext.cancelTenantPick(): void`.
- Produces: `<NotEntitledState plan="Starter" | "Pro" feature={string} />`.

- [ ] **Step 1: Failing tests**

`src/api/apiErrors.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { classifyApiError } from './apiErrors';

const httpErr = (status: number, message: unknown) => ({
  isAxiosError: true,
  response: { status, data: { statusCode: status, message } },
});

describe('classifyApiError', () => {
  it('classifies plan, dependency and override 403s as not_entitled but a permission 403 as forbidden', () => {
    expect(
      classifyApiError(httpErr(403, "Module 'analytics' is not entitled for this tenant"))
    ).toBe('not_entitled');
    expect(
      classifyApiError(
        httpErr(
          403,
          "Module 'inventory' requires dependency 'catalog', which is not entitled for this tenant"
        )
      )
    ).toBe('not_entitled');
    expect(
      classifyApiError(
        httpErr(403, "Module 'inventory' is disabled for this tenant by central override")
      )
    ).toBe('not_entitled');
    expect(classifyApiError(httpErr(403, 'Missing permission: owner.dashboard.view'))).toBe(
      'forbidden'
    );
    expect(classifyApiError(httpErr(403, ['array', 'message']))).toBe('forbidden');
  });

  it('maps 401, 5xx, transport errors and junk', () => {
    expect(classifyApiError(httpErr(401, 'Unauthorized'))).toBe('unauthorized');
    expect(classifyApiError(httpErr(503, 'x'))).toBe('server');
    expect(classifyApiError({ isAxiosError: true, code: 'ERR_NETWORK' })).toBe('offline');
    expect(classifyApiError(new Error('boom'))).toBe('unknown');
    expect(classifyApiError(undefined)).toBe('unknown');
  });
});
```

Append to `src/utils/resourceRun.test.ts` (reuse the file's existing imports of `runResource`/`CommitGate`; add `vi` to the vitest import if absent):

```ts
describe('runResource not-entitled', () => {
  it('does not serve a cached snapshot or an error for a plan 403', async () => {
    const calls: Record<string, unknown[]> = {};
    const rec = (k: string) => (v: unknown) => (calls[k] ??= []).push(v);
    const gate = new CommitGate();
    await runResource({
      key: 'ne:test',
      mode: 'initial',
      gate,
      errorMessage: 'x',
      load: async () => {
        throw {
          isAxiosError: true,
          response: {
            status: 403,
            data: { message: "Module 'analytics' is not entitled for this tenant" },
          },
        };
      },
      sink: {
        setData: rec('data'),
        setLastUpdatedAt: rec('at'),
        setError: rec('error'),
        setOffline: rec('offline'),
        setLoading: rec('loading'),
        setRefreshing: rec('refreshing'),
        setNotEntitled: rec('notEntitled'),
      },
    });
    expect(calls.notEntitled).toEqual([true]);
    expect(calls.data).toEqual([null]);
    expect(calls.error).toEqual([null]);
  });
});
```

Replace the tenant tests in `src/api/authApi.test.ts` that reference `TenantNotConfiguredError` / `defaultTenantId` with (keep the file's existing axios/apiClient mocking helpers; the snippet assumes the file mocks `apiClient.post` as `postMock`, adapt the name to what the file uses):

```ts
describe('authApi.discoverTenants', () => {
  it('posts email+password to /auth/login/discover and returns the tenant list', async () => {
    postMock.mockResolvedValueOnce({ tenants: [{ tenantId: 't1', tenantName: 'Avlija' }] });
    await expect(authApi.discoverTenants({ email: 'a@b.rs', password: 'pw' })).resolves.toEqual([
      { tenantId: 't1', tenantName: 'Avlija' },
    ]);
    expect(postMock).toHaveBeenCalledWith('/auth/login/discover', {
      email: 'a@b.rs',
      password: 'pw',
    });
  });
});
```

and add `'/auth/login/discover'` and `'/owner/live'` to the route list in `src/api/routes.contract.test.ts` where it enumerates called paths.

- [ ] **Step 2: Run** `npx vitest run src/api src/utils/resourceRun.test.ts` → FAIL (`./apiErrors` missing, `discoverTenants` missing, `notEntitled` never set).

- [ ] **Step 3: Implement**

`src/api/apiErrors.ts`:

```ts
import { isOfflineError } from '../utils/freshness';

export type ApiErrorKind =
  'not_entitled' | 'forbidden' | 'unauthorized' | 'offline' | 'server' | 'unknown';

/**
 * ModuleGuard's three 403 texts (apps/cloud-api/src/common/guards/module.guard.ts).
 * Matching the message is deliberate: a PermissionGuard 403 is also 403, and
 * telling a manager "not in your plan" when they simply lack a permission
 * would send them to buy something that would not help.
 */
const NOT_ENTITLED = [
  /is not entitled for this tenant/,
  /requires dependency .* which is not entitled/,
  /is disabled for this tenant by central override/,
];

export function classifyApiError(err: unknown): ApiErrorKind {
  if (!err || typeof err !== 'object') return 'unknown';
  const e = err as {
    isAxiosError?: boolean;
    response?: { status?: number; data?: { message?: unknown } };
  };
  const status = e.response?.status;
  if (status === undefined) return e.isAxiosError && isOfflineError(err) ? 'offline' : 'unknown';
  if (status === 401) return 'unauthorized';
  if (status === 403) {
    const msg = e.response?.data?.message;
    return typeof msg === 'string' && NOT_ENTITLED.some((re) => re.test(msg))
      ? 'not_entitled'
      : 'forbidden';
  }
  if (status >= 500) return 'server';
  return 'unknown';
}
```

(Before writing, `Read` `src/utils/freshness.ts` to confirm `isOfflineError` accepts `{ isAxiosError, code: 'ERR_NETWORK' }`; if its test in `freshness.test.ts` shows a different shape, use that shape in the apiErrors test instead.)

`resourceRun.ts`: add `setNotEntitled?(value: boolean): void;` to `ResourceSink`; import `import { classifyApiError } from '../api/apiErrors';`; in the success branch add `sink.setNotEntitled?.(false);` after `sink.setOffline(false);`; at the top of the `catch` after the `canCommit` check insert:

```ts
if (classifyApiError(err) === 'not_entitled') {
  // A plan limit is not a transient failure: showing yesterday's snapshot
  // would present data the tenant is no longer entitled to as merely stale.
  sink.setNotEntitled?.(true);
  sink.setOffline(false);
  sink.setData(null);
  sink.setError(null);
  return;
}
```

`useResource.ts`: add `notEntitled: boolean;` to `UseResourceResult`, `const [notEntitled, setNotEntitled] = useState(false);`, pass `setNotEntitled` in the sink object, and return `notEntitled`.

`ScreenState.tsx` append:

```tsx
interface NotEntitledStateProps {
  feature: string;
  plan: 'Starter' | 'Pro' | 'Enterprise';
}

/** Plan gate, not an error: no retry button, because retrying cannot help. */
export function NotEntitledState({ feature, plan }: NotEntitledStateProps) {
  return (
    <EmptyState
      icon="lock-closed-outline"
      title="Nije u vasem paketu"
      description={`${feature} je dostupno od paketa ${plan}. Obratite se podrsci za promenu paketa.`}
    />
  );
}
```

and export it from `components/index.ts`.

Each data screen: right after its `LoadingState` early return, add the gate. Dashboard:

```tsx
if (dashboard.notEntitled) return <NotEntitledState feature="Pregled poslovanja" plan="Starter" />;
```

Reports: `feature="Izvestaji" plan="Starter"`; Alerts: `feature="Upozorenja" plan="Starter"`; Inventory: `feature="Zalihe" plan="Pro"`; Restaurants: `feature="Pregled restorana" plan="Starter"` — each using that screen's own `useResource` result variable (read each file first to get its name).

`authApi.ts`:

- delete `TenantNotConfiguredError` and the `config` import;
- `LoginInput.tenantId` becomes required `tenantId: string;` and `login` uses `input.tenantId` directly;
- add:

```ts
export interface DiscoveredTenant {
  tenantId: string;
  tenantName: string;
}

  /** POST /auth/login/discover — which tenants this email+password opens. 401 on a wrong password. */
  discoverTenants: async (input: { email: string; password: string }): Promise<DiscoveredTenant[]> => {
    const res = await apiClient.post<{ tenants: DiscoveredTenant[] }>('/auth/login/discover', {
      email: input.email,
      password: input.password,
    });
    return res.tenants;
  },
```

(update the header comment's route list with `POST /auth/login/discover`).

`config.ts`: delete the `tenant` block and its comment.

`AuthContext.tsx`: extend the context type and add pending-credential handling (credentials are held in a ref only while the picker is open, never persisted):

```tsx
interface AuthContextType extends AuthState {
  /** Resolves `{ pickTenant }` when the email opens several tenants; otherwise signs in. */
  login: (email: string, password: string) => Promise<{ pickTenant: DiscoveredTenant[] } | void>;
  loginToTenant: (tenantId: string) => Promise<void>;
  cancelTenantPick: () => void;
  logout: () => Promise<void>;
  clearSessionExpired: () => void;
}
```

```tsx
// Held only between discover and the picker's choice; cleared on every exit.
const pendingRef = useRef<{ email: string; password: string } | null>(null);

const finishLogin = useCallback(
  async (email: string, password: string, tenantId: string) => {
    const { tokens, user } = await authApi.login({ email, password, tenantId });
    await persistSession(tokens, user);
  },
  [persistSession]
);

const login = useCallback(
  async (email: string, password: string) => {
    setState((prev) => ({ ...prev, isLoading: true, sessionExpired: false }));
    try {
      const tenants = await authApi.discoverTenants({ email, password });
      if (tenants.length === 1) {
        await finishLogin(email, password, tenants[0].tenantId);
        return;
      }
      pendingRef.current = { email, password };
      setState((prev) => ({ ...prev, isLoading: false }));
      return { pickTenant: tenants };
    } catch (error) {
      setState((prev) => ({ ...prev, isLoading: false }));
      throw error;
    }
  },
  [finishLogin]
);

const loginToTenant = useCallback(
  async (tenantId: string) => {
    const pending = pendingRef.current;
    if (!pending) throw new Error('Prijava je istekla, pokusajte ponovo.');
    setState((prev) => ({ ...prev, isLoading: true }));
    try {
      await finishLogin(pending.email, pending.password, tenantId);
    } catch (error) {
      setState((prev) => ({ ...prev, isLoading: false }));
      throw error;
    } finally {
      pendingRef.current = null;
    }
  },
  [finishLogin]
);

const cancelTenantPick = useCallback(() => {
  pendingRef.current = null;
}, []);
```

Remove the old `login` implementation; add `loginToTenant, cancelTenantPick` to the provider value; import `DiscoveredTenant` from `'../api/authApi'`.

`types/index.ts`: `AuthStackParamList` gains `TenantPicker: { tenants: Array<{ tenantId: string; tenantName: string }> };`.

`TenantPickerScreen.tsx`:

```tsx
import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { useAuth } from '../stores/AuthContext';
import { AuthStackParamList } from '../types';

type Props = NativeStackScreenProps<AuthStackParamList, 'TenantPicker'>;

/** Shown only when one email+password opens more than one tenant. */
export function TenantPickerScreen({ route, navigation }: Props) {
  const { theme } = useTheme();
  const { loginToTenant, cancelTenantPick } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async (tenantId: string) => {
    setBusy(tenantId);
    setError(null);
    try {
      await loginToTenant(tenantId);
    } catch {
      setError('Prijava nije uspela. Vratite se i pokusajte ponovo.');
      setBusy(null);
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Text style={[styles.title, { color: theme.colors.text }]}>Izaberite objekat</Text>
      <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
        Vas nalog postoji u vise objekata.
      </Text>
      {error && <Text style={[styles.error, { color: theme.colors.error }]}>{error}</Text>}
      <FlatList
        data={route.params.tenants}
        keyExtractor={(t) => t.tenantId}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => (
          <TouchableOpacity
            style={[
              styles.row,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
            onPress={() => void choose(item.tenantId)}
            disabled={busy !== null}
            accessibilityRole="button"
            accessibilityLabel={`Prijava u ${item.tenantName}`}
            accessibilityState={{ disabled: busy !== null, busy: busy === item.tenantId }}
          >
            <Text style={[styles.rowText, { color: theme.colors.text }]}>{item.tenantName}</Text>
            {busy === item.tenantId ? <ActivityIndicator color={theme.colors.primary} /> : null}
          </TouchableOpacity>
        )}
      />
      <TouchableOpacity
        onPress={() => {
          cancelTenantPick();
          navigation.goBack();
        }}
        accessibilityRole="button"
        accessibilityLabel="Nazad na prijavu"
        style={styles.back}
      >
        <Text style={{ color: theme.colors.primary }}>Nazad</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 24, paddingTop: 64 },
  title: { fontSize: 24, fontWeight: '700' },
  subtitle: { fontSize: 14, marginTop: 6, marginBottom: 16 },
  error: { marginBottom: 12 },
  list: { gap: 12 },
  row: {
    minHeight: 56,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rowText: { fontSize: 16, fontWeight: '500' },
  back: { alignItems: 'center', padding: 16, minHeight: 44 },
});
```

`AuthNavigator.tsx`: register `<Stack.Screen name="TenantPicker" component={TenantPickerScreen} />` (import from `'../screens/TenantPickerScreen'`) and export it from `screens/index.ts`.

`LoginScreen.tsx`: in the submit handler replace `await login(email, password)` with:

```tsx
const result = await login(email.trim(), password);
if (result && 'pickTenant' in result) {
  navigation.navigate('TenantPicker', { tenants: result.pickTenant });
}
```

and remove the `TenantNotConfiguredError` branch from its catch (a 401 keeps the existing "Pogresan email ili lozinka" message; `classifyApiError(err) === 'offline'` → "Nema internet konekcije"). Ensure the screen has `navigation` typed as `NativeStackNavigationProp<AuthStackParamList>` (read the file first; it navigates to ForgotPassword already).

- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit && npx eslint src/ --ext .ts,.tsx` → PASS.

- [ ] **Step 5: Mutation** — in `classifyApiError` return `'not_entitled'` for every 403 → the permission-403 assertion FAILS. Restore. In `resourceRun.ts` remove the `not_entitled` block → the runResource test FAILS (`notEntitled` undefined, error set). Restore → PASS.

- [ ] **Step 6: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add -A apps/owner-mobile/src
git commit -m "Log owners in without a baked-in tenant and show plan limits honestly" -m "Login now asks cloud-api which tenants the credentials open and shows a picker only when there are several. A ModuleGuard 403 renders 'Nije u vasem paketu' instead of a retryable error or a stale snapshot, while a permission 403 stays a plain error." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: owner-mobile — push registration lifecycle

**Files:**

- Create: `apps/owner-mobile/src/push/pushRegistration.ts`, `pushRegistration.test.ts`
- Create: `apps/owner-mobile/src/push/expoPushDeps.ts` (native adapter)
- Create: `apps/owner-mobile/src/stores/PushStatusContext.tsx`
- Delete: `apps/owner-mobile/src/hooks/usePushNotifications.ts` (and its export from `hooks/index.ts`)
- Modify: `src/constants/index.ts` (`PUSH_TOKEN_ID` key), `src/stores/AuthContext.tsx`, `src/App.tsx`, `src/components/PushStatusRow.tsx`, `src/screens/SettingsScreen.tsx`

**Interfaces:**

- Consumes: `classifyApiError` (Task 6); `POST/DELETE /notifications/push-tokens` (existing).
- Produces: `type PushStatus = { state: 'registered' } | { state: 'denied' } | { state: 'not_entitled' } | { state: 'unavailable'; reason: string } | { state: 'error'; reason: string }`.
- Produces: `registerPush(deps: PushDeps): Promise<PushStatus>`, `unregisterPush(deps: PushDeps): Promise<void>`, `pushStatusLabel(s: PushStatus): string`.
- Produces: `PushDeps` interface (below).

- [ ] **Step 1: Failing test** — `src/push/pushRegistration.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { PushDeps, pushStatusLabel, registerPush, unregisterPush } from './pushRegistration';

function deps(over: Partial<PushDeps> = {}): PushDeps & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    isDevice: true,
    platform: 'android',
    projectId: 'proj-1',
    getPermission: vi.fn(async () => 'granted' as const),
    requestPermission: vi.fn(async () => 'granted' as const),
    getExpoToken: vi.fn(async () => 'ExponentPushToken[abc]'),
    postToken: vi.fn(async () => ({ id: 'tok-1' })),
    deleteToken: vi.fn(async () => undefined),
    saveTokenId: vi.fn(async (id: string) => void store.set('id', id)),
    readTokenId: vi.fn(async () => store.get('id') ?? null),
    clearTokenId: vi.fn(async () => void store.delete('id')),
    ...over,
  };
}

describe('registerPush', () => {
  it('registers and stores the server token id', async () => {
    const d = deps();
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(d.postToken).toHaveBeenCalledWith({
      token: 'ExponentPushToken[abc]',
      platform: 'android',
    });
    expect(d.store.get('id')).toBe('tok-1');
  });

  it('uses the permission result AFTER asking (the old hook used the pre-request status)', async () => {
    const d = deps({ getPermission: vi.fn(async () => 'undetermined' as const) });
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(d.requestPermission).toHaveBeenCalled();
  });

  it('reports unavailable without a projectId and never asks Expo for a token', async () => {
    const d = deps({ projectId: undefined });
    await expect(registerPush(d)).resolves.toEqual({
      state: 'unavailable',
      reason: 'EAS projectId nije podesen',
    });
    expect(d.getExpoToken).not.toHaveBeenCalled();
  });

  it('reports unavailable on web/simulator', async () => {
    await expect(registerPush(deps({ isDevice: false }))).resolves.toMatchObject({
      state: 'unavailable',
    });
  });

  it('reports denied when the user refuses', async () => {
    const d = deps({
      getPermission: vi.fn(async () => 'undetermined' as const),
      requestPermission: vi.fn(async () => 'denied' as const),
    });
    await expect(registerPush(d)).resolves.toEqual({ state: 'denied' });
    expect(d.postToken).not.toHaveBeenCalled();
  });

  it('reports not_entitled on a plan 403 and stores nothing', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw {
          isAxiosError: true,
          response: {
            status: 403,
            data: { message: "Module 'notifications' is not entitled for this tenant" },
          },
        };
      }),
    });
    await expect(registerPush(d)).resolves.toEqual({ state: 'not_entitled' });
    expect(d.store.size).toBe(0);
  });
});

describe('unregisterPush', () => {
  it('deletes the server token and forgets the id', async () => {
    const d = deps();
    d.store.set('id', 'tok-1');
    await unregisterPush(d);
    expect(d.deleteToken).toHaveBeenCalledWith('tok-1');
    expect(d.store.size).toBe(0);
  });

  it('still forgets the id when the server delete fails (logout must not be blocked)', async () => {
    const d = deps({
      deleteToken: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    d.store.set('id', 'tok-1');
    await expect(unregisterPush(d)).resolves.toBeUndefined();
    expect(d.store.size).toBe(0);
  });

  it('does nothing when no token was registered', async () => {
    const d = deps();
    await unregisterPush(d);
    expect(d.deleteToken).not.toHaveBeenCalled();
  });
});

describe('pushStatusLabel', () => {
  it('gives an honest Serbian label for every state', () => {
    expect(pushStatusLabel({ state: 'registered' })).toBe('Ukljucena');
    expect(pushStatusLabel({ state: 'denied' })).toMatch(/podesavanjima telefona/);
    expect(pushStatusLabel({ state: 'not_entitled' })).toMatch(/paketu/);
    expect(pushStatusLabel({ state: 'unavailable', reason: 'X' })).toBe('Nije dostupno: X');
  });
});
```

- [ ] **Step 2: Run** `npx vitest run src/push` → FAIL (module missing).

- [ ] **Step 3: Implement** `src/push/pushRegistration.ts`:

```ts
import { classifyApiError } from '../api/apiErrors';

export type Permission = 'granted' | 'denied' | 'undetermined';

export type PushStatus =
  | { state: 'registered' }
  | { state: 'denied' }
  | { state: 'not_entitled' }
  | { state: 'unavailable'; reason: string }
  | { state: 'error'; reason: string };

/** Everything native/network is injected so the lifecycle is testable in node. */
export interface PushDeps {
  isDevice: boolean;
  platform: string;
  projectId: string | undefined;
  getPermission(): Promise<Permission>;
  requestPermission(): Promise<Permission>;
  getExpoToken(projectId: string): Promise<string>;
  postToken(body: { token: string; platform: 'android' | 'ios' | 'web' }): Promise<{ id: string }>;
  deleteToken(id: string): Promise<void>;
  saveTokenId(id: string): Promise<void>;
  readTokenId(): Promise<string | null>;
  clearTokenId(): Promise<void>;
}

export async function registerPush(d: PushDeps): Promise<PushStatus> {
  if (!d.isDevice) return { state: 'unavailable', reason: 'samo na telefonu' };
  if (d.platform !== 'android' && d.platform !== 'ios') {
    return { state: 'unavailable', reason: 'samo na telefonu' };
  }
  if (!d.projectId) return { state: 'unavailable', reason: 'EAS projectId nije podesen' };

  let permission = await d.getPermission();
  if (permission !== 'granted') permission = await d.requestPermission();
  if (permission !== 'granted') return { state: 'denied' };

  try {
    const token = await d.getExpoToken(d.projectId);
    const { id } = await d.postToken({ token, platform: d.platform });
    await d.saveTokenId(id);
    return { state: 'registered' };
  } catch (err) {
    if (classifyApiError(err) === 'not_entitled') return { state: 'not_entitled' };
    return {
      state: 'error',
      reason: err instanceof Error ? err.message : 'registracija nije uspela',
    };
  }
}

/**
 * Best effort: a failed DELETE must never keep someone signed in on a shared
 * phone. The stored id is forgotten regardless; the server also drops tokens
 * Expo reports as DeviceNotRegistered.
 */
export async function unregisterPush(d: PushDeps): Promise<void> {
  const id = await d.readTokenId();
  if (!id) return;
  try {
    await d.deleteToken(id);
  } catch {
    // intentionally swallowed, see above
  } finally {
    await d.clearTokenId();
  }
}

export function pushStatusLabel(s: PushStatus): string {
  switch (s.state) {
    case 'registered':
      return 'Ukljucena';
    case 'denied':
      return 'Odbijena - ukljucite ih u podesavanjima telefona';
    case 'not_entitled':
      return 'Nije u vasem paketu (Starter i vise)';
    case 'unavailable':
      return `Nije dostupno: ${s.reason}`;
    case 'error':
      return `Greska: ${s.reason}`;
  }
}
```

`src/push/expoPushDeps.ts`:

```ts
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { apiClient } from '../api/client';
import { STORAGE_KEYS } from '../constants';
import type { Permission, PushDeps } from './pushRegistration';

function toPermission(p: Notifications.NotificationPermissionsStatus): Permission {
  if (p.granted) return 'granted';
  return p.canAskAgain === false ? 'denied' : 'undetermined';
}

// Web has no SecureStore; push is never registered there anyway.
const store = {
  set: (v: string) =>
    Platform.OS === 'web'
      ? Promise.resolve()
      : SecureStore.setItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID, v),
  get: () =>
    Platform.OS === 'web'
      ? Promise.resolve(null)
      : SecureStore.getItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID),
  del: () =>
    Platform.OS === 'web'
      ? Promise.resolve()
      : SecureStore.deleteItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID),
};

export function expoPushDeps(): PushDeps {
  return {
    isDevice: Constants.isDevice === true,
    platform: Platform.OS,
    projectId: (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas
      ?.projectId,
    getPermission: async () => toPermission(await Notifications.getPermissionsAsync()),
    requestPermission: async () => toPermission(await Notifications.requestPermissionsAsync()),
    getExpoToken: async (projectId) => {
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: Notifications.AndroidImportance.MAX,
          lightColor: '#1a1a2e',
        });
      }
      return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    },
    postToken: (body) => apiClient.post<{ id: string }>('/notifications/push-tokens', body),
    deleteToken: async (id) => {
      await apiClient.delete<void>(`/notifications/push-tokens/${encodeURIComponent(id)}`, {
        timeout: 2000,
      });
    },
    saveTokenId: store.set,
    readTokenId: store.get,
    clearTokenId: store.del,
  };
}
```

Before using `{ id }`, `Read` `apps/cloud-api/src/modules/notifications/notifications.service.ts` `registerPushToken` and confirm its return includes the token row `id`; if it returns a different field name, use it in `postToken` and the test.

`constants/index.ts`: add `PUSH_TOKEN_ID: '@pos/push_token_id',` to `STORAGE_KEYS`.

`src/stores/PushStatusContext.tsx`:

```tsx
import React, { createContext, useContext, useState, ReactNode } from 'react';
import type { PushStatus } from '../push/pushRegistration';

const Ctx = createContext<{ status: PushStatus | null; setStatus: (s: PushStatus | null) => void }>(
  {
    status: null,
    setStatus: () => undefined,
  }
);

export function PushStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<PushStatus | null>(null);
  return <Ctx.Provider value={{ status, setStatus }}>{children}</Ctx.Provider>;
}

export const usePushStatus = () => useContext(Ctx);
```

`App.tsx`: wrap `AuthProvider` with `PushStatusProvider` (outermost of the two, so AuthContext can use it); set `Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldShowAlert: true, shouldPlaySound: true, shouldSetBadge: true }) })` once at module scope in `App.tsx` (moved from the deleted hook).

`AuthContext.tsx`:

- `const { setStatus } = usePushStatus();`
- at the end of `persistSession` (after `setState(...)`): `void registerPush(expoPushDeps()).then(setStatus);`
- in `logout`, before `await clearSession();`: `await unregisterPush(expoPushDeps()); setStatus(null);`
- in `initializeAuth`, when a valid stored session is restored: `void registerPush(expoPushDeps()).then(setStatus);` (re-registration is idempotent server-side per token).

`PushStatusRow.tsx`: drop the `label` prop; read `const { status } = usePushStatus();` and render `status ? pushStatusLabel(status) : 'Proverava se...'`.

Delete `src/hooks/usePushNotifications.ts` and its line in `hooks/index.ts`; `Grep "usePushNotifications" apps/owner-mobile/src` must return nothing.

- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit && npx eslint src/ --ext .ts,.tsx` → PASS.

- [ ] **Step 5: Mutation** — in `registerPush` replace `if (permission !== 'granted') permission = await d.requestPermission();` with nothing → "uses the permission result AFTER asking" FAILS. Restore. In `unregisterPush` move `await d.clearTokenId()` into the `try` after `deleteToken` → "still forgets the id" FAILS. Restore → PASS.

- [ ] **Step 6: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add -A apps/owner-mobile/src
git commit -m "Register the owner's push token on login and remove it on logout" -m "The old hook was never called, read the permission before asking for it, and posted a stale token. Registration is now a tested pure module run after login; logout deletes the server token best-effort before clearing the session. Settings shows the real outcome, including 'not in your plan' on Free." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: owner-mobile — global location scope, Smene i kasa, live dashboard

**Files:**

- Create: `apps/owner-mobile/src/utils/locationScope.ts`, `locationScope.test.ts`
- Create: `apps/owner-mobile/src/api/cashApi.ts`, `cashApi.test.ts`
- Create: `apps/owner-mobile/src/stores/LocationScopeContext.tsx`
- Create: `apps/owner-mobile/src/components/LocationSwitcher.tsx`
- Create: `apps/owner-mobile/src/screens/CashSessionsScreen.tsx`, `CashSessionDetailScreen.tsx`
- Modify: `src/hooks/useLocations.ts`, `src/App.tsx`, `src/navigation/MainNavigator.tsx`, `src/types/index.ts`, `src/screens/index.ts`
- Modify: `src/screens/DashboardScreen.tsx`, `ReportsScreen.tsx`, `InventoryScreen.tsx`, `AlertsScreen.tsx`

**Interfaces:**

- Consumes: `dashboardApi.getLive`, `OwnerDashboardResponse.byLocation` (Task 5); `useResource().notEntitled`, `NotEntitledState` (Task 6).
- Produces: `resolveScope(stored: string, locationIds: string[]): 'all' | string`; `GLOBAL_LOCATION_KEY = 'global.location'`.
- Produces: `useLocationScope(): { scope: 'all' | string; setScope(s): void; locations: {id: string; name: string}[]; locationIdsInScope: string[] }`.
- Produces: `cashApi.listOpen(locationId)`, `cashApi.listClosed(locationId, from, to)`, `cashApi.movements(sessionId)`, `varianceTone(minor: number | null): 'short' | 'over' | 'exact' | 'unknown'`, `mergeSessions(open, closed): CashSessionRow[]`, `lastNDays(n, now): { from: string; to: string }`.

- [ ] **Step 1: Failing tests**

`src/utils/locationScope.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { GLOBAL_LOCATION_KEY, resolveScope } from './locationScope';
import { isSessionScopedPreference } from './preferences';

describe('resolveScope', () => {
  it('keeps a stored id that is still one of the tenant locations', () => {
    expect(resolveScope('b', ['a', 'b'])).toBe('b');
  });
  it('falls back to all when the stored id is unknown', () => {
    expect(resolveScope('gone', ['a', 'b'])).toBe('all');
  });
  it('keeps all as all', () => {
    expect(resolveScope('all', ['a'])).toBe('all');
  });
  it('the persisted key is wiped on logout (shared phones)', () => {
    expect(isSessionScopedPreference(GLOBAL_LOCATION_KEY)).toBe(true);
  });
});
```

`src/api/cashApi.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { lastNDays, mergeSessions, varianceTone } from './cashApi';

describe('varianceTone', () => {
  it('negative is a shortage, positive an overage, zero exact, null unknown', () => {
    expect(varianceTone(-500)).toBe('short');
    expect(varianceTone(200)).toBe('over');
    expect(varianceTone(0)).toBe('exact');
    expect(varianceTone(null)).toBe('unknown');
  });
});

describe('mergeSessions', () => {
  it('lists open sessions first, then closed by closedAt desc', () => {
    const out = mergeSessions(
      [
        {
          id: 'o1',
          locationId: 'a',
          status: 'open',
          openedAt: '2026-09-28T08:00:00Z',
          closedAt: null,
        } as any,
      ],
      [
        {
          sessionId: 'c1',
          locationId: 'a',
          status: 'closed',
          closedAt: '2026-09-27T20:00:00Z',
        } as any,
        {
          sessionId: 'c2',
          locationId: 'b',
          status: 'closed',
          closedAt: '2026-09-28T01:00:00Z',
        } as any,
      ]
    );
    expect(out.map((r) => r.id)).toEqual(['o1', 'c2', 'c1']);
  });
});

describe('lastNDays', () => {
  it('returns an inclusive YYYY-MM-DD range ending today (local)', () => {
    expect(lastNDays(7, new Date(2026, 8, 28, 12))).toEqual({
      from: '2026-09-22',
      to: '2026-09-28',
    });
  });
});
```

- [ ] **Step 2: Run** `npx vitest run src/utils/locationScope.test.ts src/api/cashApi.test.ts` → FAIL (modules missing).

- [ ] **Step 3: Implement pure modules**

`src/utils/locationScope.ts`:

```ts
/**
 * Ends in `.location` on purpose: preferences.ts treats that suffix as
 * session-scoped, so the chosen site is wiped on logout like the per-screen
 * location filters it replaces.
 */
export const GLOBAL_LOCATION_KEY = 'global.location';

export function resolveScope(stored: string, locationIds: string[]): 'all' | string {
  return stored !== 'all' && locationIds.includes(stored) ? stored : 'all';
}
```

`src/api/cashApi.ts`:

```ts
import { apiClient } from './client';

/** One row of GET /payments/cash-sessions (payments.view, all plans). */
export interface OpenCashSession {
  id: string;
  locationId: string;
  employeeId?: string | null;
  status: string;
  openedAt: string;
  closedAt: string | null;
  openingFloatMinor?: number | null;
}

/** One row of GET /analytics/cash/sessions (analytics.reports.view, Starter+). */
export interface ClosedCashSession {
  sessionId: string;
  locationId: string;
  status: string;
  openedByEmployeeName?: string | null;
  latestCloseCountByEmployeeName?: string | null;
  openedAt?: string;
  closedAt: string;
  openingFloatMinor?: number | null;
  closingCountMinor?: number | null;
  expectedCashMinor?: number | null;
  varianceMinor?: number | null;
  reconciliationStaleAt?: string | null;
}

export interface CashSessionRow {
  id: string;
  locationId: string;
  open: boolean;
  openedAt: string | null;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  expectedCashMinor: number | null;
  closingCountMinor: number | null;
  varianceMinor: number | null;
  reconciliationStaleAt: string | null;
}

export function varianceTone(
  minor: number | null | undefined
): 'short' | 'over' | 'exact' | 'unknown' {
  if (minor === null || minor === undefined) return 'unknown';
  return minor < 0 ? 'short' : minor > 0 ? 'over' : 'exact';
}

export function mergeSessions(
  open: OpenCashSession[],
  closed: ClosedCashSession[]
): CashSessionRow[] {
  const openRows: CashSessionRow[] = open.map((s) => ({
    id: s.id,
    locationId: s.locationId,
    open: true,
    openedAt: s.openedAt,
    closedAt: null,
    openedBy: null,
    closedBy: null,
    expectedCashMinor: null,
    closingCountMinor: null,
    varianceMinor: null,
    reconciliationStaleAt: null,
  }));
  const closedRows: CashSessionRow[] = closed
    .map((s) => ({
      id: s.sessionId,
      locationId: s.locationId,
      open: false,
      openedAt: s.openedAt ?? null,
      closedAt: s.closedAt,
      openedBy: s.openedByEmployeeName ?? null,
      closedBy: s.latestCloseCountByEmployeeName ?? null,
      expectedCashMinor: s.expectedCashMinor ?? null,
      closingCountMinor: s.closingCountMinor ?? null,
      varianceMinor: s.varianceMinor ?? null,
      reconciliationStaleAt: s.reconciliationStaleAt ?? null,
    }))
    .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
  return [...openRows, ...closedRows];
}

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function lastNDays(n: number, now: Date = new Date()): { from: string; to: string } {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1));
  return { from: ymd(from), to: ymd(now) };
}

export const cashApi = {
  listOpen: async (locationId: string): Promise<OpenCashSession[]> => {
    const res = await apiClient.get<{ items?: OpenCashSession[]; data?: OpenCashSession[] }>(
      '/payments/cash-sessions',
      { params: { locationId, status: 'open', pageSize: 50 } }
    );
    return (res.items ?? res.data ?? []).map((s) => ({
      ...s,
      locationId: s.locationId ?? locationId,
    }));
  },
  listClosed: async (
    locationId: string,
    from: string,
    to: string
  ): Promise<ClosedCashSession[]> => {
    const res = await apiClient.get<{ rows: ClosedCashSession[] }>('/analytics/cash/sessions', {
      params: { locationId, from, to },
    });
    return res.rows.map((r) => ({ ...r, locationId }));
  },
  movements: (sessionId: string) =>
    apiClient.get<{ items?: unknown[]; data?: unknown[] }>(
      `/payments/cash-sessions/${encodeURIComponent(sessionId)}/movements`,
      { params: { pageSize: 100 } }
    ),
};
```

Before finalising `listOpen`, `Read` `PaymentController.paginate` (bottom of `apps/cloud-api/src/modules/payments/payment.controller.ts`) to confirm the envelope key (`items` vs `data`) and keep only the real one; update the mapping accordingly.

- [ ] **Step 4: Run** the two new test files → PASS.

- [ ] **Step 5: Wire React**

`src/hooks/useLocations.ts` — switch to `GET /locations` (tenancy, all plans), so Free tenants still get a list:

```ts
import { useCallback } from 'react';
import { apiClient } from '../api/client';
import { useResource } from './useResource';

export interface LocationOption {
  id: string;
  name: string;
}

/**
 * GET /locations (venue.view, core tenancy module) rather than /restaurants
 * (analytics module): the location list must exist on every plan, because the
 * cash screen works on Free.
 */
export function useLocations() {
  const load = useCallback(async (): Promise<LocationOption[]> => {
    const res = await apiClient.get<LocationOption[] | { items: LocationOption[] }>('/locations');
    const rows = Array.isArray(res) ? res : res.items;
    return rows.map((l) => ({ id: l.id, name: l.name }));
  }, []);
  return useResource<LocationOption[]>({
    key: 'locations',
    load,
    errorMessage: 'Nije moguce ucitati listu lokacija.',
  });
}
```

(`Grep "@Get\(\)" apps/cloud-api/src/modules/tenant/location.controller.ts -A 3` first to confirm the route and its response shape; keep only the real shape. Update callers of `useLocations` that used `RestaurantListItem` fields — `Grep "useLocations" apps/owner-mobile/src`.)

`src/stores/LocationScopeContext.tsx`:

```tsx
import React, { createContext, useContext, useMemo, ReactNode } from 'react';
import { usePersistedState } from '../hooks/usePersistedState';
import { useLocations, LocationOption } from '../hooks/useLocations';
import { GLOBAL_LOCATION_KEY, resolveScope } from '../utils/locationScope';

interface LocationScopeValue {
  scope: 'all' | string;
  setScope: (s: 'all' | string) => void;
  locations: LocationOption[];
  /** Ids the current scope covers: every location for 'all', else one. */
  locationIdsInScope: string[];
  locationsLoading: boolean;
}

const Ctx = createContext<LocationScopeValue | undefined>(undefined);

export function LocationScopeProvider({ children }: { children: ReactNode }) {
  const locationsRes = useLocations();
  const locations = locationsRes.data ?? [];
  const [stored, setStored] = usePersistedState<string>(GLOBAL_LOCATION_KEY, 'all');
  const ids = locations.map((l) => l.id);
  // Until the list loads, trust the stored value; afterwards an unknown id is 'all'.
  const scope = locationsRes.data ? resolveScope(stored, ids) : stored;
  const value = useMemo<LocationScopeValue>(
    () => ({
      scope,
      setScope: setStored,
      locations,
      locationIdsInScope: scope === 'all' ? ids : [scope],
      locationsLoading: locationsRes.loading,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope, locationsRes.data, locationsRes.loading]
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLocationScope(): LocationScopeValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useLocationScope must be used within LocationScopeProvider');
  return v;
}
```

Mount `LocationScopeProvider` inside the authenticated tree only: in `MainNavigator.tsx` wrap the `<Stack.Navigator>` in `<LocationScopeProvider>` (it then unmounts on logout, and the persisted key is session-scoped).

`src/components/LocationSwitcher.tsx`:

```tsx
import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View, FlatList } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../stores/ThemeContext';
import { useLocationScope } from '../stores/LocationScopeContext';

export function LocationSwitcher() {
  const { theme } = useTheme();
  const { scope, setScope, locations } = useLocationScope();
  const [open, setOpen] = useState(false);
  const current =
    scope === 'all'
      ? 'Sve lokacije'
      : (locations.find((l) => l.id === scope)?.name ?? 'Sve lokacije');
  const options = [{ id: 'all', name: 'Sve lokacije' }, ...locations];

  return (
    <>
      <TouchableOpacity
        onPress={() => setOpen(true)}
        style={[
          styles.chip,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Lokacija: ${current}`}
        accessibilityHint="Otvara izbor lokacije za sve ekrane"
      >
        <Ionicons name="location-outline" size={16} color={theme.colors.primary} />
        <Text style={[styles.chipText, { color: theme.colors.text }]} numberOfLines={1}>
          {current}
        </Text>
        <Ionicons name="chevron-down" size={16} color={theme.colors.textSecondary} />
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <Pressable
          style={styles.backdrop}
          onPress={() => setOpen(false)}
          accessibilityLabel="Zatvori izbor lokacije"
        />
        <View style={[styles.sheet, { backgroundColor: theme.colors.background }]}>
          <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>Izaberite lokaciju</Text>
          <FlatList
            data={options}
            keyExtractor={(o) => o.id}
            renderItem={({ item }) => {
              const selected = item.id === scope;
              return (
                <TouchableOpacity
                  style={[styles.option, { borderColor: theme.colors.border }]}
                  onPress={() => {
                    setScope(item.id);
                    setOpen(false);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={item.name}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 16 }}>{item.name}</Text>
                  {selected ? (
                    <Ionicons name="checkmark" size={20} color={theme.colors.primary} />
                  ) : null}
                </TouchableOpacity>
              );
            }}
          />
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    minHeight: 36,
    maxWidth: 240,
    alignSelf: 'flex-start',
  },
  chipText: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    maxHeight: '60%',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 16,
    gap: 8,
  },
  sheetTitle: { fontSize: 18, fontWeight: '700', marginBottom: 8 },
  option: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
```

`types/index.ts`: `MainStackParamList` gains `CashSessions: undefined; CashSessionDetail: { row: import('../api/cashApi').CashSessionRow; locationName: string };`.

`src/screens/CashSessionsScreen.tsx`:

```tsx
import React, { useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl, TouchableOpacity } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { useLocationScope } from '../stores/LocationScopeContext';
import { useResource } from '../hooks/useResource';
import { LocationSwitcher } from '../components/LocationSwitcher';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { EmptyState, ErrorState, LoadingState } from '../components/ScreenState';
import { cashApi, CashSessionRow, lastNDays, mergeSessions, varianceTone } from '../api/cashApi';
import { classifyApiError } from '../api/apiErrors';
import { formatMinor } from '../utils';
import { MainStackParamList } from '../types';

interface CashData {
  rows: CashSessionRow[];
  /** Location ids whose request failed (shown as a line, not a blank screen). */
  failed: string[];
  /** Closed history is Starter+; on Free only open sessions are listed. */
  historyNotEntitled: boolean;
}

export function CashSessionsScreen() {
  const { theme } = useTheme();
  const navigation = useNavigation<NativeStackNavigationProp<MainStackParamList>>();
  const { scope, locations, locationIdsInScope } = useLocationScope();
  const range = useMemo(() => lastNDays(7), []);
  const nameOf = (id: string) => locations.find((l) => l.id === id)?.name ?? 'Lokacija';

  const load = useCallback(async (): Promise<CashData> => {
    const failed: string[] = [];
    let historyNotEntitled = false;
    const perLocation = await Promise.all(
      locationIdsInScope.map(async (id) => {
        const [open, closed] = await Promise.allSettled([
          cashApi.listOpen(id),
          cashApi.listClosed(id, range.from, range.to),
        ]);
        if (open.status === 'rejected') failed.push(id);
        if (closed.status === 'rejected') {
          if (classifyApiError(closed.reason) === 'not_entitled') historyNotEntitled = true;
          else failed.push(id);
        }
        return {
          open: open.status === 'fulfilled' ? open.value : [],
          closed: closed.status === 'fulfilled' ? closed.value : [],
        };
      })
    );
    return {
      rows: mergeSessions(
        perLocation.flatMap((p) => p.open),
        perLocation.flatMap((p) => p.closed)
      ),
      failed: [...new Set(failed)],
      historyNotEntitled,
    };
  }, [locationIdsInScope, range]);

  const res = useResource<CashData>({
    key: `cash:${scope}:${locationIdsInScope.join(',')}:${range.from}:${range.to}`,
    load,
    enabled: locationIdsInScope.length > 0,
    errorMessage: 'Nije moguce ucitati kase.',
    refreshIntervalMs: 60_000,
  });

  const toneColor = (row: CashSessionRow) => {
    const t = varianceTone(row.varianceMinor);
    return t === 'short'
      ? theme.colors.error
      : t === 'over'
        ? theme.colors.warning
        : t === 'exact'
          ? theme.colors.success
          : theme.colors.textSecondary;
  };
  const toneLabel = (row: CashSessionRow) => {
    const t = varianceTone(row.varianceMinor);
    return t === 'short' ? 'Manjak' : t === 'over' ? 'Visak' : t === 'exact' ? 'Tacno' : '';
  };

  if (res.loading && !res.data) return <LoadingState />;
  if (res.error && !res.data)
    return <ErrorState message={res.error} onRetry={() => void res.reload()} />;

  const data = res.data;
  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View style={styles.header}>
        <LocationSwitcher />
      </View>
      <DataFreshnessBar lastUpdatedAt={res.lastUpdatedAt} offline={res.offline} />
      {data?.historyNotEntitled ? (
        <Text style={[styles.note, { color: theme.colors.textSecondary }]}>
          Istorija zatvorenih kasa nije u vasem paketu (Starter i vise). Prikazane su samo otvorene
          kase.
        </Text>
      ) : null}
      {data?.failed.length ? (
        <Text style={[styles.note, { color: theme.colors.error }]}>
          Nije ucitano za: {data.failed.map(nameOf).join(', ')}
        </Text>
      ) : null}
      <FlatList
        data={data?.rows ?? []}
        keyExtractor={(r) => r.id}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={res.refreshing}
            onRefresh={() => void res.refresh()}
            tintColor={theme.colors.primary}
          />
        }
        ListEmptyComponent={
          <EmptyState
            icon="cash-outline"
            title="Nema kasa"
            description="U poslednjih 7 dana nema otvorenih ni zatvorenih kasa."
          />
        }
        renderItem={({ item }) => (
          <TouchableOpacity
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
            onPress={() =>
              navigation.navigate('CashSessionDetail', {
                row: item,
                locationName: nameOf(item.locationId),
              })
            }
            accessibilityRole="button"
            accessibilityLabel={
              item.open
                ? `Otvorena kasa, ${nameOf(item.locationId)}`
                : `Zatvorena kasa, ${nameOf(item.locationId)}, ${toneLabel(item)} ${formatMinor(item.varianceMinor)}`
            }
          >
            <View style={styles.rowTop}>
              <Text style={[styles.loc, { color: theme.colors.text }]}>
                {nameOf(item.locationId)}
              </Text>
              <Text
                style={[
                  styles.badge,
                  { color: item.open ? theme.colors.primary : theme.colors.textSecondary },
                ]}
              >
                {item.open ? 'Otvorena' : 'Zatvorena'}
              </Text>
            </View>
            {item.open ? (
              <Text style={{ color: theme.colors.textSecondary }}>
                Otvorena {item.openedAt ? new Date(item.openedAt).toLocaleString('sr-RS') : ''}
              </Text>
            ) : (
              <>
                <Text style={{ color: theme.colors.textSecondary }}>
                  Ocekivano {formatMinor(item.expectedCashMinor)} · Prebrojano{' '}
                  {formatMinor(item.closingCountMinor)}
                </Text>
                <Text style={[styles.variance, { color: toneColor(item) }]}>
                  {toneLabel(item)} {item.varianceMinor && item.varianceMinor > 0 ? '+' : ''}
                  {formatMinor(item.varianceMinor)}
                </Text>
              </>
            )}
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  note: { paddingHorizontal: 16, paddingVertical: 6, fontSize: 13 },
  list: { padding: 16, gap: 12, paddingBottom: 48 },
  card: { borderWidth: 1, borderRadius: 12, padding: 16, gap: 4, minHeight: 44 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  loc: { fontSize: 16, fontWeight: '600' },
  badge: { fontSize: 13, fontWeight: '600' },
  variance: { fontSize: 18, fontWeight: '700', marginTop: 4 },
});
```

`src/screens/CashSessionDetailScreen.tsx`:

```tsx
import React, { useCallback } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { useResource } from '../hooks/useResource';
import { cashApi, varianceTone } from '../api/cashApi';
import { formatMinor } from '../utils';
import { MainStackParamList } from '../types';

type Props = NativeStackScreenProps<MainStackParamList, 'CashSessionDetail'>;

interface Movement {
  id: string;
  type: string;
  amountMinor: number;
  createdAt: string;
  note?: string | null;
}

export function CashSessionDetailScreen({ route }: Props) {
  const { theme } = useTheme();
  const { row, locationName } = route.params;
  const load = useCallback(async () => {
    const res = await cashApi.movements(row.id);
    return (res.items ?? res.data ?? []) as Movement[];
  }, [row.id]);
  const movements = useResource<Movement[]>({
    key: `cash:movements:${row.id}`,
    load,
    errorMessage: 'Kretanja nisu ucitana.',
  });
  const tone = varianceTone(row.varianceMinor);
  const color =
    tone === 'short'
      ? theme.colors.error
      : tone === 'over'
        ? theme.colors.warning
        : theme.colors.success;

  const Line = ({ k, v, c }: { k: string; v: string; c?: string }) => (
    <View style={styles.line} accessible accessibilityLabel={`${k}: ${v}`}>
      <Text style={{ color: theme.colors.textSecondary }}>{k}</Text>
      <Text style={{ color: c ?? theme.colors.text, fontWeight: '600' }}>{v}</Text>
    </View>
  );

  return (
    <ScrollView
      style={{ backgroundColor: theme.colors.background }}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.title, { color: theme.colors.text }]}>{locationName}</Text>
      <Line k="Status" v={row.open ? 'Otvorena' : 'Zatvorena'} />
      <Line k="Otvorena" v={row.openedAt ? new Date(row.openedAt).toLocaleString('sr-RS') : '-'} />
      <Line k="Zatvorena" v={row.closedAt ? new Date(row.closedAt).toLocaleString('sr-RS') : '-'} />
      {row.openedBy ? <Line k="Otvorio" v={row.openedBy} /> : null}
      {row.closedBy ? <Line k="Prebrojao" v={row.closedBy} /> : null}
      {!row.open ? (
        <>
          <Line k="Ocekivano" v={formatMinor(row.expectedCashMinor)} />
          <Line k="Prebrojano" v={formatMinor(row.closingCountMinor)} />
          <Line
            k={tone === 'short' ? 'Manjak' : tone === 'over' ? 'Visak' : 'Razlika'}
            v={formatMinor(row.varianceMinor)}
            c={color}
          />
        </>
      ) : null}
      {row.reconciliationStaleAt ? (
        <Text style={{ color: theme.colors.warning }}>
          Usaglasavanje je zastarelo (posle zatvaranja su stigle nove uplate).
        </Text>
      ) : null}
      <Text style={[styles.section, { color: theme.colors.text }]}>Kretanja</Text>
      {movements.error ? (
        <Text style={{ color: theme.colors.error }}>{movements.error}</Text>
      ) : null}
      {(movements.data ?? []).map((m) => (
        <Line
          key={m.id}
          k={`${m.type} · ${new Date(m.createdAt).toLocaleTimeString('sr-RS')}`}
          v={formatMinor(m.amountMinor)}
        />
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 10, paddingBottom: 48 },
  title: { fontSize: 20, fontWeight: '700', marginBottom: 6 },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 32,
    alignItems: 'center',
  },
  section: { fontSize: 16, fontWeight: '700', marginTop: 16 },
});
```

(Before finalising `Movement`, `Grep "cashMovements = pgTable" -A 20` in the schema and use its real amount/type/note column names.)

`MainNavigator.tsx`: add

```tsx
      <Stack.Screen name="CashSessions" component={CashSessionsScreen} options={{ title: 'Smene i kasa', headerBackTitle: 'Nazad' }} />
      <Stack.Screen name="CashSessionDetail" component={CashSessionDetailScreen} options={{ title: 'Kasa', headerBackTitle: 'Nazad' }} />
```

and export both screens from `screens/index.ts`.

`DashboardScreen.tsx`:

- `const { scope } = useLocationScope();`
- add quick action first in `quickActions`: `{ label: 'Smene i kasa', hint: 'Otvara otvorene i zatvorene kase', icon: 'cash-outline', color: theme.colors.primary, onPress: () => navigation.navigate('CashSessions') }`.
- live resource:

```tsx
const loadLive = useCallback(
  () => dashboardApi.getLive(scope === 'all' ? undefined : scope),
  [scope]
);
const live = useResource({
  key: `owner:live:${scope}`,
  load: loadLive,
  errorMessage: 'Uzivo podaci nisu ucitani.',
  refreshIntervalMs: AUTO_REFRESH_INTERVAL_MS,
});
```

- scoped stats: when `scope !== 'all'`, derive from `dashboard.data?.byLocation.find((l) => l.locationId === scope)`: revenue card value `formatCurrency(loc.revenue)`, change `loc.revenueChangePct`; orders card `String(loc.orderCount)`, change `''`; drop the rating card for a single location (the API has no per-location rating) and drop "Aktivni stolovi" everywhere (replaced by the live tile).
- render `<LocationSwitcher />` under the welcome header, and after the stats grid a "Uzivo" section with two `StatCard`s: `label="Zauzeti stolovi" value={String(live.data?.totals.openTables ?? '–')}` and `label="Zahtevi gostiju" value={String(live.data?.totals.openGuestRequests ?? '–')}` (both `change=""`). With `scope !== 'all'` the endpoint already returns one location, so `totals` is that location.

`ReportsScreen.tsx` / `AlertsScreen.tsx` / `InventoryScreen.tsx`: remove the per-screen location `FilterChips` / `usePersistedState('<screen>.location', ...)` and read `useLocationScope()` instead:

- Reports: `const locationId = scope === 'all' ? locations[0]?.id : scope;` (keep the existing first-location fallback because `/analytics/*` requires one; render `<LocationSwitcher />` and, when `scope === 'all'`, a caption `Izvestaj za: {locations[0]?.name}`).
- Alerts: when `scope !== 'all'` pass it as the existing `locationId` filter param; else none.
- Inventory: filter the warehouse list to `w.locationId === scope` when `scope !== 'all'` (confirm the `Warehouse` type carries `locationId` in `inventoryApi.ts`; if not, add it from `/inventory/warehouses`'s real response after `Read`ing the inventory controller's warehouses handler).

`App.tsx`: no change for location scope (provider lives in MainNavigator).

- [ ] **Step 6: Run** `npx vitest run && npx tsc --noEmit && npx eslint src/ --ext .ts,.tsx` → PASS.

- [ ] **Step 7: Mutation** — in `resolveScope` return `stored` unconditionally → "falls back to all" FAILS. Restore. In `varianceTone` swap `'short'`/`'over'` → varianceTone test FAILS. Restore. Rename `GLOBAL_LOCATION_KEY` to `'global.site'` → the session-scoped assertion FAILS. Restore → PASS.

- [ ] **Step 8: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add -A apps/owner-mobile/src
git commit -m "Add Smene i kasa, a global location switcher and live dashboard counters" -m "Owners could not see cash sessions at all, and each screen had its own location filter while the dashboard had none. One persisted scope (wiped on logout) now drives dashboard, reports, alerts, inventory and cash. Shortages are red and labelled, open sessions work on every plan, closed history degrades to a plan note on Free." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: `owner-mobile-web` compose service, Playwright capture, full stack verification

**Files:**

- Create: `infrastructure/docker/Dockerfile.owner-mobile-web`
- Modify: `infrastructure/docker/docker-compose.yml`, `infrastructure/docker/.env.example`
- Create: `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-owner-mobile.cjs` (outside the repo; not committed)

**Interfaces:**

- Consumes: everything above; `nginx-spa.conf` `/api/backend/` proxy.
- Produces: `http://localhost:13006` serving the web export; screenshots in `D:/Claude/Ugostiteljski POS/materijali/screenshots/owner-mobile-*.png`.

- [ ] **Step 1: Dockerfile** — `infrastructure/docker/Dockerfile.owner-mobile-web`:

```dockerfile
# owner-mobile as an Expo WEB export, for local verification on the Docker
# stack only (the product ships as native EAS builds). Same shape as
# Dockerfile.guest-web: repo-root context, offline pnpm install from a fetched
# store, static files behind the shared nginx SPA config. The app calls
# /api/backend/* same-origin; nginx rewrites that to cloud-api's /api/v1/*.
# No proxy identity (blanked below): owner-mobile is a direct bearer-token
# tenant caller, which ProxyIdentityGuard allows on tenant routes.
FROM node:20-alpine AS base
RUN corepack enable && corepack prepare pnpm@9.6.0 --activate
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN pnpm config set store-dir /pnpm/store

FROM base AS fetch
WORKDIR /app
COPY pnpm-lock.yaml ./
RUN pnpm fetch --ignore-scripts

FROM base AS build
WORKDIR /app
COPY --from=fetch /pnpm/store /pnpm/store
COPY . .
RUN rm -rf node_modules .git apps/*/node_modules apps/*/dist apps/*/dist-web packages/*/node_modules packages/*/dist
RUN pnpm install --offline --frozen-lockfile --ignore-scripts --filter "@pos/owner-mobile..."
ENV EXPO_PUBLIC_API_URL=/api/backend
ENV EXPO_NO_TELEMETRY=1
RUN pnpm --filter "@pos/owner-mobile" run export:web

FROM nginx:1.27-alpine AS production
RUN rm -rf /usr/share/nginx/html/* && rm -f /etc/nginx/conf.d/default.conf
COPY infrastructure/docker/nginx-spa.conf /etc/nginx/conf.d/default.conf
RUN sed -i 's/${PROXY_IDENTITY}//g' /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/owner-mobile/dist-web /usr/share/nginx/html
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:80/healthz || exit 1
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
```

`nginx-spa.conf` serves `/assets/` with long caching; Expo's web export writes `/_expo/static/...` and `/assets/...`. `Read` `nginx-spa.conf` lines 150-180: if `/_expo/` is not covered by `location /`'s `try_files`, it still falls through to static files (try_files `$uri`) — confirm in Step 4 by loading the page, not by assumption.

- [ ] **Step 2: Compose + env** — add to `docker-compose.yml` after `guest-web`:

```yaml
# ─── owner-mobile-web (Expo web export, LOCAL VERIFICATION ONLY) ────────
# The product is a native app (EAS). This service exists so owner-mobile can
# be exercised end to end against the local stack at phone size. Bearer
# auth, no proxy identity - same trust shape as the native app.
owner-mobile-web:
  build:
    context: ../..
    dockerfile: infrastructure/docker/Dockerfile.owner-mobile-web
  container_name: ugpos-owner-mobile-web
  restart: unless-stopped
  depends_on:
    cloud-api:
      condition: service_healthy
  ports:
    - '${OWNER_MOBILE_WEB_PORT:-13006}:80'
  networks:
    - ugpos-net
```

`.env.example`: add `OWNER_MOBILE_WEB_PORT=13006` next to `GUEST_WEB_PORT`; in local `.env` add the same line plus `INTERNAL_JOB_TOKEN=<generated>` (Task 3).

- [ ] **Step 3: Build and start** (Docker Desktop must be running; `docker info` succeeds first)

```bash
cd "D:/Claude/Ugostiteljski POS/repo/infrastructure/docker"
docker compose --env-file .env build cloud-api cloud-worker owner-mobile-web
docker compose --env-file .env up -d
docker compose --env-file .env ps
```

Expected: `ugpos-owner-mobile-web` healthy; `curl -s -o /dev/null -w "%{http_code}" http://localhost:13006/` → `200`; `curl -s -X POST http://localhost:13006/api/backend/auth/login/discover -H "content-type: application/json" -d "{\"email\":\"nobody@x.rs\",\"password\":\"x\"}"` → `401` with `Invalid email or password`.

- [ ] **Step 4: Capture script** — `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-owner-mobile.cjs`:

```js
// Phone-size screenshots of owner-mobile's web export on the LOCAL Docker stack.
// Logs in through the UI; the demo password is read from seed.ts at runtime so
// it is never copied into this file.
const fs = require('fs');
const path = require('path');
const { chromium } = require(
  require.resolve('@playwright/test', {
    paths: ['D:/Claude/Ugostiteljski POS/repo/apps/pos-web'],
  })
);

const OUT = 'D:/Claude/Ugostiteljski POS/materijali/screenshots';
const APP = 'http://localhost:13006';
fs.mkdirSync(OUT, { recursive: true });

const seed = fs.readFileSync(
  'D:/Claude/Ugostiteljski POS/repo/apps/cloud-api/src/database/seed.ts',
  'utf8'
);
const m =
  seed.match(/DEMO_EMPLOYEE_PASSWORD\s*=\s*['"]([^'"]+)['"]/) ||
  fs
    .readFileSync(
      'D:/Claude/Ugostiteljski POS/repo/apps/cloud-api/src/database/seed-credentials.ts',
      'utf8'
    )
    .match(/DEMO_EMPLOYEE_PASSWORD\s*=\s*['"]([^'"]+)['"]/);
if (!m) throw new Error('DEMO_EMPLOYEE_PASSWORD not found in seed files');
const PASSWORD = m[1];
const EMAIL = 'marko@demo.rs';

async function shot(page, name, wait = 1200) {
  await page.waitForTimeout(wait);
  await page.screenshot({ path: path.join(OUT, `owner-mobile-${name}.png`) });
  console.log('shot', name);
}

(async () => {
  const browser = await chromium.launch();
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: scheme,
      locale: 'sr-RS',
    });
    const page = await ctx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('console error:', msg.text());
    });
    await page.goto(APP);
    await shot(page, `login-${scheme}`);
    await page.getByLabel(/email/i).fill(EMAIL);
    await page.getByLabel(/lozink/i).fill(PASSWORD);
    await page.getByRole('button', { name: /prijav/i }).click();
    if (
      await page
        .getByText('Izaberite objekat')
        .isVisible({ timeout: 4000 })
        .catch(() => false)
    ) {
      await shot(page, `tenant-picker-${scheme}`);
      await page
        .getByRole('button', { name: /Prijava u/ })
        .first()
        .click();
    }
    await page.getByText(/Dobrodosli/).waitFor({ timeout: 15000 });
    await shot(page, `dashboard-all-${scheme}`, 2500);
    await page.getByRole('button', { name: /^Lokacija:/ }).click();
    await shot(page, `location-switcher-${scheme}`);
    await page.getByRole('radio').nth(1).click();
    await shot(page, `dashboard-one-${scheme}`, 2500);
    await page.getByRole('button', { name: /Smene i kasa/ }).click();
    await shot(page, `cash-sessions-${scheme}`, 2500);
    const firstRow = page.getByRole('button', { name: /kasa,/ }).first();
    if (await firstRow.isVisible().catch(() => false)) {
      await firstRow.click();
      await shot(page, `cash-detail-${scheme}`, 2000);
      await page.goBack();
    }
    await page.goto(APP);
    await page
      .getByText(/Podesavanja/)
      .last()
      .click();
    await shot(page, `settings-${scheme}`);
    await ctx.close();
  }
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
```

Run: `node "D:/Claude/Ugostiteljski POS/materijali/src/snimanje-owner-mobile.cjs"`
Expected: 12-16 `shot ...` lines, exit 0, no `console error:` lines. Open every PNG with `Read` and check: login has no tenant field; dashboard shows "Zauzeti stolovi"/"Zahtevi gostiju"; switcher lists "Sve lokacije" + seeded locations; cash rows show red "Manjak" for negative variance (if the demo data has none, close a session with a short count through POS on 18081 first, then re-run); Settings shows "Push obavestenja: Nije dostupno: samo na telefonu" and no biometrics/language rows. If the seeded tenant is on a plan without analytics, the dashboard must show "Nije u vasem paketu" — that is the correct result, record it.

If a label locator misses (React Native Web maps `accessibilityLabel` to `aria-label`), fix the locator in the script, never the product copy.

- [ ] **Step 5: Push + daily-summary verification on the stack**

```bash
cd "D:/Claude/Ugostiteljski POS/repo/infrastructure/docker"
TOKEN=$(grep '^INTERNAL_JOB_TOKEN=' .env | cut -d= -f2)
docker compose --env-file .env exec cloud-api wget -qO- --header "x-internal-job-token: $TOKEN" --post-data '' http://localhost:3000/api/v1/internal/jobs/daily-summary
docker compose --env-file .env exec cloud-api wget -qO- --header "x-internal-job-token: wrong" --post-data '' http://localhost:3000/api/v1/internal/jobs/daily-summary; echo "exit=$?"
docker compose --env-file .env logs cloud-worker --since 20m | grep -i "daily" | tail -5
```

Expected: first call `{"raised":N,"skipped":M}` (N = locations currently in their 23:00 hour, often 0 — that is correct); wrong token → non-zero exit (401). Worker log shows the repeatable job completing every 15 min.

Guest request push: create one through guest-web (13005, scan flow as in `dokaz-guest-qr.cjs`), then:

```bash
docker compose --env-file .env exec postgres psql -U postgres -d ugostiteljski_pos -c "select ne.event_type, nd.channel, nd.status, left(nd.error,60) from notification_deliveries nd join notification_events ne on ne.id = nd.notification_event_id where ne.event_type in ('guest.request_created','sales.daily_summary') order by nd.created_at desc limit 10;"
```

Expected: `guest.request_created` rows only for the owner employee; `push` rows end `failed` with the Noop provider's reason when Expo push is unconfigured (honest), `in_app` rows `delivered`/`sent`. No row left `queued`. (Confirm the exact column names with `\d notification_deliveries` first.)

- [ ] **Step 6: Full suites**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && npm run build --prefix packages/module-registry && npm run build --prefix packages/contracts && npm run build --prefix packages/entitlement-contracts
cd apps/cloud-api && npx jest
cd ../cloud-worker && npx vitest run
cd ../owner-mobile && npx vitest run && npx tsc --noEmit && npx eslint src/ --ext .ts,.tsx
cd ../.. && pnpm exec prettier --write "apps/owner-mobile/**/*.{ts,tsx,json}" "apps/cloud-api/src/modules/{auth,owner,notifications,guest-requests}/**/*.ts" "apps/cloud-worker/src/**/*.ts" docs/superpowers
```

Expected: all green; prettier makes no semantic changes (commit its formatting in this task).

- [ ] **Step 7: Commit**

```bash
cd "D:/Claude/Ugostiteljski POS/repo" && git add infrastructure/docker/Dockerfile.owner-mobile-web infrastructure/docker/docker-compose.yml infrastructure/docker/.env.example
git add -u
git commit -m "Serve owner-mobile's web export on the local stack for verification" -m "The user's rule is that 'it works' is proven on the local Docker stack. owner-mobile-web (port 13006) builds the Expo web export and serves it behind the shared nginx proxy, so the app runs against the real cloud-api at phone size and can be captured with Playwright." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Report to the user: screenshot paths, which states were observed (including any "Nije u vasem paketu"), the delivery rows, and anything that could not be verified (native push delivery, EAS build — both need an Expo account).
