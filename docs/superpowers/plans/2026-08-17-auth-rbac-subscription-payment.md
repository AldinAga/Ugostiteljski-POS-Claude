# Auth, RBAC, SubscriptionGuard, Payment Correctness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire up real authentication, enforce the already-implemented RBAC and subscription
guards on every route, and fix payment capture so it can't leave the database in a
partially-applied state — in that order, since RBAC needs auth and nothing downstream needs
to wait on payment correctness.

**Architecture:** All work lands in `apps/cloud-api`. No new services, no new apps. Reuses
existing real logic (`RbacService`, `PermissionGuard`, `SubscriptionSnapshotGuard`,
`EntitlementService`) that already works but is never attached to a route. Auth is new:
JWT issuance layered onto the existing `employees` table (no new `users` table).

**Tech Stack:** NestJS 10, drizzle-orm 0.33 (node-postgres driver), `@nestjs/jwt` (new
dependency), Jest (already configured), class-validator DTOs (existing pattern).

**Spec:** `docs/superpowers/specs/2026-08-17-auth-rbac-subscription-payment-design.md`

## Global Constraints

- All work is scoped to `apps/cloud-api` only.
- Password hashing stays PBKDF2 (100k iterations, SHA-512, salted) — explicitly approved,
  do not introduce argon2/bcrypt.
- No refresh-token rotation, no `POST /auth/register` implementation, no
  `module-registry`/`entitlement-contracts` package wiring, no Device Registry — all
  explicitly out of scope for this round.
- Every task ends with `cd apps/cloud-api && npx tsc --noEmit` and the relevant Jest tests
  passing before committing.
- Commit after each task individually.
- Never use `git push`, `git reset --hard`, or any destructive git command.
- JWT payload carries only `{ employeeId, tenantId }` — no roles/permissions embedded
  (RBAC always re-checks fresh against the DB via the existing `RbacService`).

---

### Task 1: Extract `PasswordHasherService` and fix the PIN-verification bug

**Files:**

- Create: `apps/cloud-api/src/common/security/password-hasher.service.ts`
- Create: `apps/cloud-api/src/common/security/password-hasher.service.spec.ts`
- Modify: `apps/cloud-api/src/modules/auth/employee.service.ts`
- Modify: `apps/cloud-api/src/modules/auth/auth.module.ts`

**Interfaces:**

- Produces: `PasswordHasherService.hash(plaintext: string): string`,
  `PasswordHasherService.verify(plaintext: string, stored: string): boolean` — used by
  Task 2/3 for password-based login.

**Context:** `employee.service.ts`'s `verifyPin` currently calls `this.hashPin(pin)` (which
generates a **new random salt every call**) and compares the result to the stored
`employee.pinHash` — this can never match except by astronomical coincidence, so PIN login
is currently completely broken. The existing-but-unused `verifyPinHash(pin, storedHash)`
method correctly extracts the salt from the stored hash and re-hashes with it. This task
fixes that bug as a side effect of extracting the shared hasher.

- [ ] **Step 1: Write the failing tests**

```typescript
// apps/cloud-api/src/common/security/password-hasher.service.spec.ts
import { PasswordHasherService } from './password-hasher.service';

describe('PasswordHasherService', () => {
  let service: PasswordHasherService;

  beforeEach(() => {
    service = new PasswordHasherService();
  });

  it('produces a "salt:hash" formatted string', () => {
    const result = service.hash('correct horse battery staple');
    expect(result).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
  });

  it('verifies a correct plaintext against its own hash', () => {
    const stored = service.hash('my-pin-1234');
    expect(service.verify('my-pin-1234', stored)).toBe(true);
  });

  it('rejects an incorrect plaintext', () => {
    const stored = service.hash('my-pin-1234');
    expect(service.verify('wrong-pin', stored)).toBe(false);
  });

  it('produces different hashes for the same input on repeated calls (random salt)', () => {
    const a = service.hash('same-input');
    const b = service.hash('same-input');
    expect(a).not.toBe(b);
    expect(service.verify('same-input', a)).toBe(true);
    expect(service.verify('same-input', b)).toBe(true);
  });

  it('rejects a malformed stored hash without throwing', () => {
    expect(service.verify('anything', 'not-a-valid-hash')).toBe(false);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd apps/cloud-api && npx jest common/security/password-hasher.service.spec.ts`
Expected: FAIL — `Cannot find module './password-hasher.service'`.

- [ ] **Step 3: Implement `PasswordHasherService`**

```typescript
// apps/cloud-api/src/common/security/password-hasher.service.ts
import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Shared PBKDF2-based password/PIN hasher.
 *
 * 100k iterations, SHA-512, 64-byte derived key, random 16-byte salt per hash.
 * Storage format: "<hex salt>:<hex hash>".
 */
@Injectable()
export class PasswordHasherService {
  hash(plaintext: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
    return `${salt}:${derived}`;
  }

  verify(plaintext: string, stored: string): boolean {
    const parts = stored.split(':');
    if (parts.length !== 2) return false;
    const [salt, expected] = parts;
    if (!salt || !expected) return false;
    const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
    return derived === expected;
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd apps/cloud-api && npx jest common/security/password-hasher.service.spec.ts`
Expected: PASS, all 5 tests.

- [ ] **Step 5: Refactor `employee.service.ts` to use the shared service, fixing the bug**

In `apps/cloud-api/src/modules/auth/employee.service.ts`:

Change the constructor and imports:

```typescript
import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

@Injectable()
export class EmployeeService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly passwordHasher: PasswordHasherService,
  ) {}
```

Change the `create` method's hash call:

```typescript
  async create(data: { tenantId: string; locationId?: string; email?: string; firstName: string; lastName: string; phone?: string; employeeCode: string; pin: string; userId?: string }) {
    const pinHash = this.passwordHasher.hash(data.pin);
```

Replace `verifyPin` (this is the bug fix — was comparing a fresh hash to the stored one,
now correctly verifies against the stored hash):

```typescript
  async verifyPin(tenantId: string, employeeCode: string, pin: string): Promise<schema.Employee | null> {
    const employee = await this.findByCode(tenantId, employeeCode);
    if (!employee || !employee.isActive) return null;
    if (!employee.pinHash) return null;
    return this.passwordHasher.verify(pin, employee.pinHash) ? employee : null;
  }
```

Delete the now-unused private `hashPin` and `verifyPinHash` methods entirely (both replaced
by `PasswordHasherService`).

- [ ] **Step 6: Register `PasswordHasherService` in `auth.module.ts`**

In `apps/cloud-api/src/modules/auth/auth.module.ts`, add `PasswordHasherService` to both
`providers` and `exports`:

```typescript
import { PasswordHasherService } from '../../common/security/password-hasher.service';
// ... existing imports

@Module({
  imports: [ConfigModule],
  providers: [
    AuthController,
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
  ],
  controllers: [AuthController, RoleController, EmployeeController],
  exports: [
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
  ],
})
export class AuthModule {}
```

- [ ] **Step 7: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit && npx jest common/security auth/employee`
Expected: typecheck clean, all tests pass (including any pre-existing `employee.service`
tests — if there's an existing spec file exercising `verifyPin`, its expectations should
now reflect _correct_ PIN verification; if it currently asserts the broken always-false
behavior, that assertion needs updating to assert correct verification instead — check
`apps/cloud-api/src/modules/auth/employee.service.spec.ts` if it exists).

- [ ] **Step 8: Commit**

```bash
git add apps/cloud-api/src/common/security apps/cloud-api/src/modules/auth/employee.service.ts apps/cloud-api/src/modules/auth/auth.module.ts
git commit -m "fix(auth): extract PasswordHasherService, fix PIN verification bug (was comparing against a freshly re-salted hash, never matched)"
```

---

### Task 2: Add `password_hash` column and `AuthTokenService`

**Files:**

- Create: `apps/cloud-api/src/database/migrations/<next-numbered>_employees_password_hash.sql` (exact filename determined by `drizzle-kit generate` — see Step 1)
- Modify: `apps/cloud-api/src/database/schema/index.ts`
- Create: `apps/cloud-api/src/modules/auth/auth-token.service.ts`
- Create: `apps/cloud-api/src/modules/auth/auth-token.service.spec.ts`
- Modify: `apps/cloud-api/package.json`
- Modify: `apps/cloud-api/src/modules/auth/auth.module.ts`

**Interfaces:**

- Consumes: `PasswordHasherService` (Task 1).
- Produces: `AuthTokenService.issueAccessToken(employeeId: string, tenantId: string): { token: string, expiresIn: number }`,
  `AuthTokenService.verifyAccessToken(token: string): { employeeId: string, tenantId: string } | null` —
  used by Task 3 (login/verify-pin endpoints) and Task 4 (`JwtAuthGuard`).

- [ ] **Step 1: Add the `password_hash` column to the schema**

In `apps/cloud-api/src/database/schema/index.ts`, find the `employees` table definition and
add one field after `pinHash`:

```typescript
  pinHash: varchar('pin_hash', { length: 255 }),
  passwordHash: varchar('password_hash', { length: 255 }),
```

Generate the migration:
Run: `cd apps/cloud-api && pnpm db:generate`
This produces a new numbered SQL file under `src/database/migrations/` — note its exact
filename for the commit step.

- [ ] **Step 2: Add `@nestjs/jwt` dependency**

Run: `cd apps/cloud-api && pnpm add @nestjs/jwt`

- [ ] **Step 3: Write the failing tests for `AuthTokenService`**

```typescript
// apps/cloud-api/src/modules/auth/auth-token.service.spec.ts
import { JwtService } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';

describe('AuthTokenService', () => {
  let service: AuthTokenService;

  beforeEach(() => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    service = new AuthTokenService(jwtService);
  });

  it('issues a token that verifies back to the same employeeId/tenantId', () => {
    const { token, expiresIn } = service.issueAccessToken('emp-1', 'tenant-1');
    expect(typeof token).toBe('string');
    expect(expiresIn).toBe(900);
    const decoded = service.verifyAccessToken(token);
    expect(decoded).toEqual({ employeeId: 'emp-1', tenantId: 'tenant-1' });
  });

  it('returns null for a tampered token', () => {
    const { token } = service.issueAccessToken('emp-1', 'tenant-1');
    const tampered = token.slice(0, -2) + 'xx';
    expect(service.verifyAccessToken(tampered)).toBeNull();
  });

  it('returns null for garbage input', () => {
    expect(service.verifyAccessToken('not-a-jwt')).toBeNull();
  });

  it('returns null for an expired token', () => {
    const jwtService = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    const shortLivedService = new AuthTokenService(jwtService);
    const token = jwtService.sign(
      { employeeId: 'emp-1', tenantId: 'tenant-1' },
      { expiresIn: '0s' }
    );
    // give the clock a moment to pass the 0s expiry
    return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
      expect(shortLivedService.verifyAccessToken(token)).toBeNull();
    });
  });
});
```

- [ ] **Step 4: Run the tests to verify they fail**

Run: `cd apps/cloud-api && npx jest modules/auth/auth-token.service.spec.ts`
Expected: FAIL — `Cannot find module './auth-token.service'`.

- [ ] **Step 5: Implement `AuthTokenService`**

```typescript
// apps/cloud-api/src/modules/auth/auth-token.service.ts
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

const DEFAULT_ACCESS_TTL_SECONDS = 900;

export interface AccessTokenPayload {
  employeeId: string;
  tenantId: string;
}

@Injectable()
export class AuthTokenService {
  constructor(private readonly jwtService: JwtService) {}

  issueAccessToken(employeeId: string, tenantId: string): { token: string; expiresIn: number } {
    const expiresIn = Number(process.env.JWT_ACCESS_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const token = this.jwtService.sign({ employeeId, tenantId } satisfies AccessTokenPayload, {
      expiresIn,
    });
    return { token, expiresIn };
  }

  verifyAccessToken(token: string): AccessTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<AccessTokenPayload>(token);
      if (!decoded?.employeeId || !decoded?.tenantId) return null;
      return { employeeId: decoded.employeeId, tenantId: decoded.tenantId };
    } catch {
      return null;
    }
  }
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd apps/cloud-api && npx jest modules/auth/auth-token.service.spec.ts`
Expected: PASS, all 4 tests.

- [ ] **Step 7: Register `JwtModule` and `AuthTokenService` in `auth.module.ts`**

```typescript
import { JwtModule } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';
// ... existing imports

@Module({
  imports: [
    ConfigModule,
    JwtModule.register({
      secret: process.env.JWT_SECRET ?? 'dev-only-insecure-default-secret-change-in-production',
      signOptions: { expiresIn: process.env.JWT_ACCESS_TTL_SECONDS ?? '900s' },
    }),
  ],
  providers: [
    AuthController,
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
    AuthTokenService,
  ],
  controllers: [AuthController, RoleController, EmployeeController],
  exports: [
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
    AuthTokenService,
  ],
})
export class AuthModule {}
```

Note the insecure dev-default secret — flag with a code comment that `JWT_SECRET` is
required in any real deployment; this is acceptable for local dev per the existing config
pattern (other secrets in this codebase follow the same env-var-with-dev-fallback style —
verify against `apps/cloud-api/src/config/` during implementation and match its convention).

- [ ] **Step 8: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit && npx jest modules/auth`
Expected: clean typecheck, all tests pass.

- [ ] **Step 9: Commit**

```bash
git add apps/cloud-api/src/database/schema/index.ts apps/cloud-api/src/database/migrations apps/cloud-api/src/modules/auth/auth-token.service.ts apps/cloud-api/src/modules/auth/auth-token.service.spec.ts apps/cloud-api/src/modules/auth/auth.module.ts apps/cloud-api/package.json apps/cloud-api/pnpm-lock.yaml
git commit -m "feat(auth): add password_hash column and AuthTokenService (JWT issuance)"
```

---

### Task 3: Wire real login, PIN-login token issuance, and `/auth/me`

**Files:**

- Modify: `apps/cloud-api/src/modules/auth/auth.controller.ts`
- Modify: `apps/cloud-api/src/modules/auth/auth.dto.ts`
- Modify: `apps/cloud-api/src/modules/auth/employee.controller.ts`
- Modify: `apps/cloud-api/src/modules/auth/employee.service.ts`
- Create: `apps/cloud-api/src/modules/auth/auth.controller.spec.ts`
- Create: `apps/cloud-api/src/modules/auth/employee.controller.e2e-spec.ts` (or extend an existing e2e spec file if `apps/cloud-api/test/` already has one for employees — check first)

**Interfaces:**

- Consumes: `PasswordHasherService` (Task 1), `AuthTokenService` (Task 2).
- Produces: `POST /auth/login` and `POST /employees/verify-pin` both now return an
  `accessToken` — consumed by Task 4's `JwtAuthGuard` tests and any future client code.

- [ ] **Step 1: Add `tenantId` to `LoginDto` and a login lookup method to `EmployeeService`**

In `apps/cloud-api/src/modules/auth/auth.dto.ts`, add a required `tenantId` to `LoginDto`
(employees are tenant-scoped, email isn't globally unique):

```typescript
export class LoginDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  email!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password!: string;
}
```

In `apps/cloud-api/src/modules/auth/employee.service.ts`, add a lookup-by-email method
(mirrors the existing `findByCode` pattern) and a `verifyPassword` method:

```typescript
  async findByEmail(tenantId: string, email: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.email, email)))
      .limit(1);
    return employee;
  }

  async verifyPassword(tenantId: string, email: string, password: string): Promise<schema.Employee | null> {
    const employee = await this.findByEmail(tenantId, email);
    if (!employee || !employee.isActive || !employee.passwordHash) return null;
    return this.passwordHasher.verify(password, employee.passwordHash) ? employee : null;
  }
```

- [ ] **Step 2: Write the failing test for the login endpoint**

```typescript
// apps/cloud-api/src/modules/auth/auth.controller.spec.ts
import { UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';

describe('AuthController.login', () => {
  it('returns an access token for valid credentials', async () => {
    const employee = {
      id: 'emp-1',
      tenantId: 't-1',
      email: 'a@b.com',
      firstName: 'A',
      lastName: 'B',
    };
    const employeeService = {
      verifyPassword: jest.fn().mockResolvedValue(employee),
    } as unknown as EmployeeService;
    const tokenService = {
      issueAccessToken: jest.fn().mockReturnValue({ token: 'jwt-token', expiresIn: 900 }),
    } as unknown as AuthTokenService;
    const controller = new AuthController(employeeService, tokenService);

    const result = await controller.login({
      tenantId: 't-1',
      email: 'a@b.com',
      password: 'secret',
    });

    expect(employeeService.verifyPassword).toHaveBeenCalledWith('t-1', 'a@b.com', 'secret');
    expect(tokenService.issueAccessToken).toHaveBeenCalledWith('emp-1', 't-1');
    expect(result).toEqual({
      accessToken: 'jwt-token',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'A', lastName: 'B', email: 'a@b.com' },
    });
  });

  it('throws 401 for invalid credentials', async () => {
    const employeeService = {
      verifyPassword: jest.fn().mockResolvedValue(null),
    } as unknown as EmployeeService;
    const tokenService = { issueAccessToken: jest.fn() } as unknown as AuthTokenService;
    const controller = new AuthController(employeeService, tokenService);

    await expect(
      controller.login({ tenantId: 't-1', email: 'a@b.com', password: 'wrong' })
    ).rejects.toThrow(UnauthorizedException);
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd apps/cloud-api && npx jest modules/auth/auth.controller.spec.ts`
Expected: FAIL — `AuthController` constructor doesn't accept these dependencies yet /
`login` doesn't return this shape.

- [ ] **Step 4: Implement the real `AuthController`**

Replace `apps/cloud-api/src/modules/auth/auth.controller.ts` entirely:

```typescript
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { LoginDto, RegisterDto } from './auth.dto';

@ApiTags('auth')
@Controller('auth')
@SkipTenancy()
export class AuthController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService,
    private readonly rbacService: RbacService
  ) {}

  @Post('register')
  @ApiOperation({ summary: 'Placeholder - tenant/employee onboarding not yet implemented' })
  @HttpCode(HttpStatus.CREATED)
  @SkipAuth()
  register(@Body() _data: RegisterDto) {
    return {
      message: 'Registration endpoint placeholder',
      implemented: false,
    };
  }

  @Post('login')
  @ApiOperation({ summary: 'Email + password login for web/admin users' })
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  async login(@Body() body: LoginDto) {
    const employee = await this.employeeService.verifyPassword(
      body.tenantId,
      body.email,
      body.password
    );
    if (!employee) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const { token, expiresIn } = this.authTokenService.issueAccessToken(
      employee.id,
      employee.tenantId
    );
    return {
      accessToken: token,
      expiresIn,
      employee: {
        id: employee.id,
        firstName: employee.firstName,
        lastName: employee.lastName,
        email: employee.email,
      },
    };
  }

  @Get('me')
  @ApiOperation({ summary: 'Current authenticated employee + effective permissions' })
  async me(@Req() request: any) {
    const employee = await this.employeeService.findById(request.employeeId);
    const permissions = await this.rbacService.getEffectivePermissions(
      request.tenantId,
      request.employeeId
    );
    return {
      id: employee.id,
      firstName: employee.firstName,
      lastName: employee.lastName,
      email: employee.email,
      tenantId: employee.tenantId,
      permissions,
    };
  }
}
```

Note: `SkipAuth` decorator/guard is created in Task 4 — this file references it now so
Task 4 can register the guard globally without a second pass over this controller. If Task 4
hasn't run yet, this import will fail to resolve; that's expected and fine since these tasks
execute in order within one plan.

- [ ] **Step 5: Wire PIN-verify to also issue a token**

In `apps/cloud-api/src/modules/auth/employee.controller.ts`, inject `AuthTokenService` and
update `verifyPin`:

```typescript
import { AuthTokenService } from './auth-token.service';
// ... existing imports

@ApiTags('employees')
@Controller('employees')
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService
  ) {}

  // ... existing methods unchanged ...

  @Post('verify-pin')
  @ApiOperation({ summary: 'Verify employee PIN (POS login)' })
  @ApiResponse({ status: 200, description: 'PIN verification result' })
  async verifyPin(@Body() body: VerifyPinDto) {
    const employee = await this.employeeService.verifyPin(
      body.tenantId,
      body.employeeCode,
      body.pin
    );
    if (!employee) {
      return { verified: false };
    }
    const { token, expiresIn } = this.authTokenService.issueAccessToken(
      employee.id,
      employee.tenantId
    );
    return { verified: true, employeeId: employee.id, accessToken: token, expiresIn };
  }
}
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd apps/cloud-api && npx jest modules/auth/auth.controller.spec.ts`
Expected: PASS, both tests. (Full typecheck happens in Step 8 after Task 4's `SkipAuth`
decorator exists — expect `tsc` to still fail on the missing `jwt-auth.decorator` import
until then; that's expected mid-task state, not a regression.)

- [ ] **Step 7: Commit**

```bash
git add apps/cloud-api/src/modules/auth
git commit -m "feat(auth): wire real login (email+password) and PIN-verify token issuance, replace placeholder /auth/me"
```

---

### Task 4: `JwtAuthGuard`, `@SkipAuth()` decorator, global registration

**Files:**

- Create: `apps/cloud-api/src/common/guards/jwt-auth.guard.ts`
- Create: `apps/cloud-api/src/common/guards/jwt-auth.decorator.ts`
- Create: `apps/cloud-api/src/common/guards/jwt-auth.guard.spec.ts`
- Modify: `apps/cloud-api/src/common/guards/index.ts`
- Modify: `apps/cloud-api/src/app.module.ts`
- Modify: `apps/cloud-api/src/modules/subscription/entitlement.controller.ts`
- Modify: `apps/cloud-api/src/modules/health/health.controller.ts`

**Interfaces:**

- Consumes: `AuthTokenService` (Task 2).
- Produces: sets `request.employeeId` — consumed by the already-existing `PermissionGuard`
  (no changes needed there, it already reads this exact field) and by Task 3's `/auth/me`.

- [ ] **Step 1: Write the `@SkipAuth()` decorator (mirrors `@SkipTenancy()`)**

```typescript
// apps/cloud-api/src/common/guards/jwt-auth.decorator.ts
import { SetMetadata } from '@nestjs/common';

export const SKIP_AUTH_KEY = 'skipAuth';
export const SkipAuth = () => SetMetadata(SKIP_AUTH_KEY, true);
```

- [ ] **Step 2: Write the failing tests for `JwtAuthGuard`**

```typescript
// apps/cloud-api/src/common/guards/jwt-auth.guard.spec.ts
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthTokenService } from '../../modules/auth/auth-token.service';

function mockContext(request: any, skipAuth = false): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  let tokenService: jest.Mocked<AuthTokenService>;
  let reflector: Reflector;
  let guard: JwtAuthGuard;

  beforeEach(() => {
    tokenService = { verifyAccessToken: jest.fn() } as any;
    reflector = new Reflector();
    guard = new JwtAuthGuard(reflector, tokenService);
  });

  it('allows a request with a valid token and matching tenantId', async () => {
    tokenService.verifyAccessToken.mockReturnValue({ employeeId: 'emp-1', tenantId: 'tenant-1' });
    const request: any = { headers: { authorization: 'Bearer valid-token' }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    const result = await guard.canActivate(mockContext(request));

    expect(result).toBe(true);
    expect(request.employeeId).toBe('emp-1');
  });

  it('rejects a request with no Authorization header', async () => {
    const request: any = { headers: {}, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects an invalid/expired token', async () => {
    tokenService.verifyAccessToken.mockReturnValue(null);
    const request: any = { headers: { authorization: 'Bearer bad-token' }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects when token tenantId does not match request tenantId', async () => {
    tokenService.verifyAccessToken.mockReturnValue({ employeeId: 'emp-1', tenantId: 'tenant-A' });
    const request: any = { headers: { authorization: 'Bearer valid-token' }, tenantId: 'tenant-B' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('allows a @SkipAuth() route through without a token', async () => {
    const request: any = { headers: {} };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(true);
    const result = await guard.canActivate(mockContext(request));
    expect(result).toBe(true);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd apps/cloud-api && npx jest common/guards/jwt-auth.guard.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement `JwtAuthGuard`**

```typescript
// apps/cloud-api/src/common/guards/jwt-auth.guard.ts
import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { AuthTokenService } from '../../modules/auth/auth-token.service';

/**
 * Global JWT auth guard.
 *
 * Reads Authorization: Bearer <token>, verifies it, and cross-checks the
 * token's tenantId against request.tenantId (already set by TenancyGuard,
 * which runs before this guard in the chain) to prevent a valid token for
 * one tenant being replayed against a different tenant's x-tenant-id header.
 *
 * Sets request.employeeId on success, consumed by PermissionGuard.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authTokenService: AuthTokenService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skipAuth = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipAuth) return true;

    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers?.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing Authorization header');
    }

    const token = authHeader.slice('Bearer '.length);
    const decoded = this.authTokenService.verifyAccessToken(token);
    if (!decoded) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    if (request.tenantId && decoded.tenantId !== request.tenantId) {
      throw new UnauthorizedException('Token tenant does not match request tenant context');
    }

    request.employeeId = decoded.employeeId;
    return true;
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd apps/cloud-api && npx jest common/guards/jwt-auth.guard.spec.ts`
Expected: PASS, all 5 tests.

- [ ] **Step 6: Export the new guard/decorator from `common/guards/index.ts`**

```typescript
export { PermissionGuard } from './permission.guard';
export { RequirePermission, PERMISSION_KEY } from './permissions.decorator';
export { TenancyGuard } from './tenancy.guard';
export { SkipTenancy, SKIP_TENANCY_KEY, TenantId, TENANT_ID_KEY } from './tenancy.decorator';
export { JwtAuthGuard } from './jwt-auth.guard';
export { SkipAuth, SKIP_AUTH_KEY } from './jwt-auth.decorator';
```

- [ ] **Step 7: Mark the public routes with `@SkipAuth()`**

In `apps/cloud-api/src/modules/subscription/entitlement.controller.ts`, add `@SkipAuth()`
to `GET current/:tenantId` (needed to check subscription status while locked out) and
`POST webhooks/subscription` (external provider callback, can't carry an employee JWT):

```typescript
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
// add @SkipAuth() above the two handler decorators for these two routes specifically
```

In `apps/cloud-api/src/modules/health/health.controller.ts`, add `@SkipAuth()` at the
controller level (all three health routes — `live`, `ready`, `build-info` — must stay
reachable for infra monitoring without auth):

```typescript
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';

@ApiTags('health')
@Controller('health')
@SkipAuth()
export class HealthController {
```

(`AuthController`'s `login`/`register` already got `@SkipAuth()` in Task 3.
`employees/verify-pin` also needs it — add `@SkipAuth()` to that one handler in
`employee.controller.ts`.)

- [ ] **Step 8: Register `JwtAuthGuard` globally in `app.module.ts`**

```typescript
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
// ... existing imports

  providers: [
    {
      provide: APP_FILTER,
      useClass: ErrorFilter,
    },
    {
      provide: APP_GUARD,
      useClass: TenancyGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
```

(Guard registration order in the `providers` array is execution order — `TenancyGuard` runs
first as it already does, `JwtAuthGuard` second. `SubscriptionSnapshotGuard` and
`PermissionGuard`'s global registration happen in later tasks, appended after this one.)

- [ ] **Step 9: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit && npx jest`
Expected: typecheck clean. Existing e2e specs for previously-unauthenticated routes (e.g.
`catalog.e2e-spec.ts`, `kds.e2e-spec.ts`, any others) will now fail with 401 since they don't
send a token yet — this is expected at this point in the plan; fixing e2e test fixtures to
include a valid token is Step 10.

- [ ] **Step 10: Update existing e2e test fixtures to include an auth token**

Find every `*.e2e-spec.ts` file under `apps/cloud-api/src/modules/` (run
`find apps/cloud-api/src -name "*.e2e-spec.ts"` to enumerate them). Each one needs a helper
that logs in (or verifies a seeded PIN) before making requests, then sends
`Authorization: Bearer <token>` on every request. Add a shared test helper:

```typescript
// apps/cloud-api/test/helpers/auth-test-helper.ts
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';

export async function loginTestEmployee(
  app: INestApplication,
  tenantId: string,
  employeeCode: string,
  pin: string
): Promise<string> {
  const response = await request(app.getHttpServer())
    .post('/employees/verify-pin')
    .send({ tenantId, employeeCode, pin });
  if (!response.body.accessToken) {
    throw new Error(`Test login failed: ${JSON.stringify(response.body)}`);
  }
  return response.body.accessToken;
}
```

Update each existing e2e spec's `beforeAll`/`beforeEach` to seed a test employee (with a
known PIN) via the existing test fixtures/seed pattern already used in that spec file, call
`loginTestEmployee`, and attach `.set('Authorization', \`Bearer ${token}\`)`to every request
in that file. This is mechanical, repeated per file — apply the same pattern to each`*.e2e-spec.ts` found, matching whatever tenant/employee seeding convention each file
already uses for its other test data.

- [ ] **Step 11: Verify again**

Run: `cd apps/cloud-api && npx tsc --noEmit && npx jest`
Expected: all tests pass, including the updated e2e specs.

- [ ] **Step 12: Commit**

```bash
git add apps/cloud-api/src/common/guards apps/cloud-api/src/app.module.ts apps/cloud-api/src/modules/subscription/entitlement.controller.ts apps/cloud-api/src/modules/health/health.controller.ts apps/cloud-api/src/modules/auth/employee.controller.ts apps/cloud-api/test
git commit -m "feat(auth): add JwtAuthGuard, register globally, mark public routes with @SkipAuth(), update e2e fixtures to authenticate"
```

---

### Task 5: Apply RBAC (`@RequirePermission`) across all controllers + register `PermissionGuard` globally

**Files:**

- Modify: `apps/cloud-api/src/app.module.ts`
- Modify: `apps/cloud-api/src/modules/catalog/catalog.controller.ts`
- Modify: `apps/cloud-api/src/modules/orders/order.controller.ts`
- Modify: `apps/cloud-api/src/modules/payments/payment.controller.ts`
- Modify: `apps/cloud-api/src/modules/inventory/inventory.controller.ts`
- Modify: `apps/cloud-api/src/modules/kds/kds.controller.ts`
- Modify: `apps/cloud-api/src/modules/tenant/tenant.controller.ts`
- Modify: `apps/cloud-api/src/modules/tenant/location.controller.ts`
- Modify: `apps/cloud-api/src/modules/tenant/area.controller.ts`
- Modify: `apps/cloud-api/src/modules/tenant/table.controller.ts`
- Modify: `apps/cloud-api/src/database/seed.ts` (or wherever role/permission seed data lives — check first)
- Create/modify: e2e specs per controller to assert 403 without permission, 200 with it

**Context:** `PermissionGuard` and `RbacService` are already real and already correctly read
`request.employeeId`/`request.tenantId` — which now exist thanks to Task 4's `JwtAuthGuard`.
This task only adds `@RequirePermission('key')` decorators (the exact pattern already
demonstrated working in this codebase) to routes, and registers the guard globally. No new
guard logic is written in this task.

Permission keys below follow Master Spec §4 and Phase 2 §64's published vocabulary where an
exact match exists; where a route doesn't map cleanly to a published key (e.g. generic order
`changeStatus`, `close`), a reasonable key is chosen and noted — refining the taxonomy later
is not blocking, the goal of this task is proving enforcement works end-to-end.

- [ ] **Step 1: Register `PermissionGuard` globally in `app.module.ts`**

Add a third `APP_GUARD` entry (after `TenancyGuard`, `JwtAuthGuard` — `SubscriptionSnapshotGuard`
is added in Task 6, positioned between `JwtAuthGuard` and `PermissionGuard` per the design's
guard order):

```typescript
import { PermissionGuard } from './common/guards/permission.guard';
// ... existing imports

  providers: [
    { provide: APP_FILTER, useClass: ErrorFilter },
    { provide: APP_GUARD, useClass: TenancyGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
  ],
```

(`PermissionGuard` already no-ops on routes with no `@RequirePermission` metadata — safe to
register globally before any decorators are added; the remaining steps add the decorators.)

- [ ] **Step 2: Check existing role/permission seed data**

Run: `grep -n "permissions\|roles" apps/cloud-api/src/database/seed.ts | head -40` and read
the surrounding context. If a full permission-key catalog is already seeded, note which keys
from the list below are missing and add them to the seed data (matching the existing seed
data's structure/format exactly). If no seed data exists for permissions, create it following
whatever pattern the rest of `seed.ts` uses for other entities.

- [ ] **Step 3: Catalog — add `@RequirePermission`**

In `apps/cloud-api/src/modules/catalog/catalog.controller.ts`, add
`import { RequirePermission } from '../../common/guards/permissions.decorator';` and decorate:

| Route                                        | Permission key   |
| -------------------------------------------- | ---------------- |
| `POST tax-profiles`                          | `catalog.manage` |
| `POST categories`                            | `catalog.manage` |
| `POST products`                              | `catalog.manage` |
| `PUT products/:id`                           | `catalog.manage` |
| `POST products/:id/variants`                 | `catalog.manage` |
| `POST modifier-groups`                       | `catalog.manage` |
| `POST products/:id/modifier-groups/:groupId` | `catalog.manage` |
| `POST price-lists`                           | `catalog.manage` |

All `GET` routes in this controller stay unguarded (tenant-scoped read access, matching
Master Spec §4's `catalog.view` being a lighter-weight permission most roles have — leaving
reads open within a tenant is an accepted simplification for this round).

Example of the exact decorator placement (apply the same shape to each row above):

```typescript
  @Post('tax-profiles')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Kreiraj poreski profil' })
  async createTaxProfile(@Body() data: CreateTaxProfileDto) {
```

- [ ] **Step 4: Orders — add `@RequirePermission`**

In `apps/cloud-api/src/modules/orders/order.controller.ts`:

| Route                             | Permission key            |
| --------------------------------- | ------------------------- |
| `POST /orders` (create)           | `orders.create`           |
| `POST :id/items` (addItem)        | `orders.add_item`         |
| `POST :id/send-to-kitchen`        | `orders.send`             |
| `PATCH :id/status` (changeStatus) | `orders.send`             |
| `PATCH :id/items/:itemId/void`    | `orders.cancel_sent_item` |
| `POST :id/cancel`                 | `orders.cancel_order`     |
| `POST :id/close`                  | `orders.send`             |
| `PATCH :id/tip`                   | `orders.add_item`         |

`GET` routes (`list`, `findById`) stay unguarded.

- [ ] **Step 5: Payments — add `@RequirePermission`**

In `apps/cloud-api/src/modules/payments/payment.controller.ts`:

| Route                              | Permission key                   |
| ---------------------------------- | -------------------------------- |
| `POST methods`                     | `settings.manage`                |
| `POST /` (capturePayment)          | `payments.create`                |
| `POST cash-sessions` (open)        | `cash_shifts.open`               |
| `POST cash-sessions/:id/close`     | `cash_shifts.close`              |
| `POST cash-sessions/:id/reconcile` | `cash_shifts.approve_difference` |
| `POST cash-sessions/:id/movements` | `cash_shifts.cash_in`            |
| `POST discounts` (applyDiscount)   | `orders.discount`                |

`GET` routes (`listMethods`, `listPayments`, `listCashSessions`, `listCashMovements`,
`findPayment`) stay unguarded.

- [ ] **Step 6: KDS — add `@RequirePermission`**

In `apps/cloud-api/src/modules/kds/kds.controller.ts`:

| Route                      | Permission key       |
| -------------------------- | -------------------- |
| `POST stations`            | `kds.manage_station` |
| `PATCH stations/:id`       | `kds.manage_station` |
| `PATCH items/:itemId/bump` | `kds.bump_ticket`    |

`GET` routes (`stations`, `board`, `items`) stay unguarded.

- [ ] **Step 7: Inventory — add `@RequirePermission`**

In `apps/cloud-api/src/modules/inventory/inventory.controller.ts`:

| Route                               | Permission key                     |
| ----------------------------------- | ---------------------------------- |
| `POST units-of-measure`             | `inventory.settings.manage`        |
| `PATCH units-of-measure/:id`        | `inventory.settings.manage`        |
| `DELETE units-of-measure/:id`       | `inventory.settings.manage`        |
| `POST warehouses`                   | `inventory.settings.manage`        |
| `PATCH warehouses/:id`              | `inventory.settings.manage`        |
| `DELETE warehouses/:id`             | `inventory.settings.manage`        |
| `POST suppliers`                    | `procurement.supplier.create`      |
| `PATCH suppliers/:id`               | `procurement.supplier.update`      |
| `DELETE suppliers/:id`              | `procurement.supplier.update`      |
| `POST products`                     | `inventory.item.create`            |
| `PATCH products/:id`                | `inventory.item.update`            |
| `DELETE products/:id`               | `inventory.item.deactivate`        |
| `POST products/:id/opening-balance` | `inventory.opening_balance.create` |
| `POST movements/adjustment`         | `inventory.adjustment.create`      |
| `POST movements/wastage`            | `inventory.adjustment.create`      |
| `POST movements/transfer`           | `inventory.adjustment.create`      |
| `PUT products/:id/ingredients`      | `inventory.item.update`            |
| `POST purchase-orders`              | `procurement.po.create`            |
| `PATCH purchase-orders/:id`         | `procurement.po.update_draft`      |
| `DELETE purchase-orders/:id`        | `procurement.po.cancel`            |
| `PATCH purchase-orders/:id/submit`  | `procurement.po.submit`            |
| `PATCH purchase-orders/:id/receive` | `procurement.goods_receipt.post`   |
| `PATCH purchase-orders/:id/cancel`  | `procurement.po.cancel`            |
| `POST stock-receipts`               | `procurement.goods_receipt.create` |
| `PATCH stock-receipts/:id/post`     | `procurement.goods_receipt.post`   |
| `POST stock-counts`                 | `inventory.adjustment.create`      |
| `PATCH stock-counts/:id/set-line`   | `inventory.adjustment.create`      |
| `PATCH stock-counts/:id/complete`   | `inventory.adjustment.create`      |
| `PATCH stock-counts/:id/post`       | `inventory.adjustment.create`      |

`GET` routes stay unguarded.

- [ ] **Step 8: Tenant/Location/Area/Table — add `@RequirePermission`**

In `tenant.controller.ts`, `location.controller.ts`, `area.controller.ts`,
`table.controller.ts`: all `POST`/`PUT`/`DELETE` routes get `settings.manage`. `GET` routes
and `table.controller.ts`'s `PUT :id/status` (operational, high-frequency, low-risk) stay
unguarded.

- [ ] **Step 9: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 10: Update/add e2e tests asserting enforcement**

For at least one route per controller touched (catalog, orders, payments, inventory, kds,
tenant), add or extend an e2e test asserting: (a) a request with a valid token but an
employee/role lacking the required permission returns 403, (b) the same request with a role
that has the permission (or the seeded owner/admin bypass role) succeeds. Follow whatever
e2e test file already exists per module (e.g. `catalog.e2e-spec.ts`); if a module has no e2e
spec yet, skip adding one net-new file for it in this task — extending existing coverage is
the goal, not achieving 100% coverage in one pass.

- [ ] **Step 11: Run the full test suite**

Run: `cd apps/cloud-api && npx jest`
Expected: all pass. If a pre-existing e2e test's seeded test employee has no role/permission
assigned, it will now start failing with 403 — fix by assigning that test employee an
appropriate role in the seed/fixture (matching Step 2's seed data), not by removing the
`@RequirePermission` decorator.

- [ ] **Step 12: Commit**

```bash
git add apps/cloud-api/src/app.module.ts apps/cloud-api/src/modules/catalog apps/cloud-api/src/modules/orders apps/cloud-api/src/modules/payments apps/cloud-api/src/modules/inventory apps/cloud-api/src/modules/kds apps/cloud-api/src/modules/tenant apps/cloud-api/src/database/seed.ts apps/cloud-api/test
git commit -m "feat(rbac): register PermissionGuard globally, apply @RequirePermission across catalog/orders/payments/inventory/kds/tenant mutating routes"
```

---

### Task 6: Register `SubscriptionSnapshotGuard` globally

**Files:**

- Modify: `apps/cloud-api/src/app.module.ts`
- Modify: `apps/cloud-api/src/modules/auth/auth.controller.ts` (mark `login`/`register` also skip-subscription — reuse `@SkipAuth()`)
- Create/extend: an e2e spec asserting hard-lock behavior

**Context:** `SubscriptionSnapshotGuard` already does real signature/expiry/revocation
verification (per the design doc's investigation findings) — this task only attaches it.
Per the design, it reuses the same `@SkipAuth()` metadata key as `JwtAuthGuard` for its
allowlist, since both guards share the same "routes that must work while locked out" list
(Master Spec §17.4): login, PIN-verify, health, entitlement status/webhook.

- [ ] **Step 1: Make `SubscriptionSnapshotGuard` respect `@SkipAuth()`**

In `apps/cloud-api/src/modules/subscription/subscription.guard.ts`, add the same skip check
`JwtAuthGuard` uses:

```typescript
import { Injectable, CanActivate, ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';
import { EntitlementService } from './entitlement.service';

@Injectable()
export class SubscriptionSnapshotGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlementService: EntitlementService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const request = context.switchToHttp().getRequest();
    // ... rest of the existing method body unchanged ...
```

(Only the constructor and the new skip-check at the top of `canActivate` change — the
existing snapshot-fetch/verify/error-handling logic below it stays exactly as-is.)

- [ ] **Step 2: Register globally in `app.module.ts`, positioned between `JwtAuthGuard` and `PermissionGuard`**

```typescript
import { SubscriptionSnapshotGuard } from './modules/subscription/subscription.guard';
// ... existing imports

  providers: [
    { provide: APP_FILTER, useClass: ErrorFilter },
    { provide: APP_GUARD, useClass: TenancyGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: SubscriptionSnapshotGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
  ],
```

- [ ] **Step 3: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Run the full test suite — expect new failures from missing entitlement fixtures**

Run: `cd apps/cloud-api && npx jest`
Every e2e test that isn't `@SkipAuth()`-exempt now requires an active entitlement snapshot
for its test tenant to pass `SubscriptionSnapshotGuard`. Check
`apps/cloud-api/src/modules/subscription/entitlement.service.ts` for however entitlement
snapshots get created in tests today (look for existing subscription/entitlement e2e specs
to find the seeding pattern) and add the same seeding step to every other e2e spec's
`beforeAll`/`beforeEach` — mechanical, same fix repeated per file, matching Task 4 Step 10's
approach for auth tokens.

- [ ] **Step 5: Add an e2e test proving hard-lock actually blocks**

Add a test (in `subscription`'s own e2e spec, or a new
`apps/cloud-api/src/modules/subscription/hard-lock.e2e-spec.ts` if none exists) that: seeds a
tenant with an _expired_ entitlement snapshot, makes an authenticated request to a non-skip
route (e.g. `GET /orders`), and asserts the response status is `402` with
`code: 'subscription_expired'`. Then asserts `GET /health/live` and
`GET /entitlements/current/:tenantId` still succeed for the same expired tenant.

- [ ] **Step 6: Run the full suite again**

Run: `cd apps/cloud-api && npx jest`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add apps/cloud-api/src/modules/subscription/subscription.guard.ts apps/cloud-api/src/app.module.ts apps/cloud-api/test
git commit -m "feat(subscription): register SubscriptionSnapshotGuard globally with @SkipAuth() allowlist, add hard-lock e2e proof"
```

---

### Task 7: Make `capturePayment` transactional

**Files:**

- Modify: `apps/cloud-api/src/modules/payments/payment.service.ts`
- Modify/create: `apps/cloud-api/src/modules/payments/payment.service.spec.ts`

**Interfaces:** No signature changes to any public method — `capturePayment`,
`createCashMovement`, `applyPaidToOrder`, `ensureOrder`, `ensureCashSession` keep their
existing call shapes for all _other_ callers; they gain an optional trailing `db` parameter
(defaulting to `this.db`) so `capturePayment` can thread a transaction handle through them.

- [ ] **Step 1: Write the failing test proving the current bug**

```typescript
// apps/cloud-api/src/modules/payments/payment.service.spec.ts (add to existing file, or create if none exists)
describe('PaymentService.capturePayment transactionality', () => {
  it('rolls back the payment insert if applying paid-to-order fails', async () => {
    // Use a real (test) Postgres connection per this repo's existing integration
    // test setup (check apps/cloud-api/test/ for the DB test harness pattern used
    // by other *.service.spec.ts files with DB access, e.g. catalog.service.spec.ts).
    // Seed a tenant + order via that harness.
    //
    // Force applyPaidToOrder to throw by making the order id invalid mid-flow:
    // capture with a valid orderId, but monkey-patch/spy the order update step to
    // throw after the payment insert has happened.
    //
    // Assert: after the thrown error, querying schema.payments for that order
    // returns zero rows (the insert was rolled back, not left orphaned).
  });
});
```

Note: the exact test harness (real test-Postgres vs. mocked `db`) must match whatever
`apps/cloud-api`'s other integration-style specs already use — check
`apps/cloud-api/src/modules/catalog/catalog.service.spec.ts` or similar for the established
pattern before writing this test, since `capturePayment`'s bug can only be proven with a
real transactional database (a fully mocked `db.transaction` would trivially "pass" without
proving real rollback behavior).

- [ ] **Step 2: Run the test to verify it fails (proving the current bug)**

Run: `cd apps/cloud-api && npx jest modules/payments/payment.service.spec.ts`
Expected: FAIL — the payment row is NOT rolled back today (this is the bug the design
doc describes).

- [ ] **Step 3: Thread an optional `db` parameter through the helper methods**

In `apps/cloud-api/src/modules/payments/payment.service.ts`:

```typescript
  private async ensureOrder(id: string, db: any = this.db) {
    const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, id)).limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  private async ensureCashSession(id: string, db: any = this.db) {
    const [session] = await db.select().from(schema.cashSessions).where(eq(schema.cashSessions.id, id)).limit(1);
    if (!session) throw new NotFoundException('Kasa nije pronađena');
    return session;
  }

  async createCashMovement(data: {
    cashSessionId: string;
    type: string;
    amountMinor: number;
    paymentId?: string;
    employeeId?: string;
    note?: string;
  }, db: any = this.db) {
    await this.ensureCashSession(data.cashSessionId, db);
    const [movement] = await db.insert(schema.cashMovements).values({
      id: crypto.randomUUID(),
      cashSessionId: data.cashSessionId,
      type: data.type as any,
      amountMinor: data.amountMinor,
      paymentId: data.paymentId,
      employeeId: data.employeeId,
      note: data.note,
      createdAt: new Date(),
    }).returning();
    return movement;
  }

  private async applyPaidToOrder(orderId: string, amountMinor: number, tipMinor: number, db: any = this.db) {
    const order = await this.ensureOrder(orderId, db);
    const paidMinor = order.paidMinor + amountMinor;
    const set: Record<string, unknown> = {
      paidMinor,
      tipMinor: order.tipMinor + tipMinor,
      updatedAt: new Date(),
    };
    if (paidMinor >= order.totalMinor && order.status !== 'closed') {
      set.status = 'closed';
      set.closedAt = new Date();
      if (order.tableId) {
        await db.update(schema.tables).set({ status: 'available', updatedAt: new Date() }).where(eq(schema.tables.id, order.tableId));
      }
    }
    await db.update(schema.orders).set(set).where(eq(schema.orders.id, orderId));
  }
```

(Every other existing caller of these four methods keeps working unchanged — the new
parameter is optional and defaults to the existing `this.db` behavior.)

- [ ] **Step 4: Wrap `capturePayment`'s write sequence in a transaction**

```typescript
  async capturePayment(data: {
    tenantId: string;
    locationId: string;
    orderId: string;
    paymentMethodId?: string;
    methodType?: string;
    amountMinor: number;
    tipMinor?: number;
    currency?: string;
    reference?: string;
    employeeId?: string;
    cashSessionId?: string;
    allocations?: Array<{ orderItemId?: string; amountMinor: number }>;
  }) {
    if (data.amountMinor <= 0) throw new BadRequestException('Iznos plaćanja mora biti veći od nule');
    const order = await this.ensureOrder(data.orderId);
    const now = new Date();

    const paymentId = await this.db.transaction(async (tx: any) => {
      const [payment] = await tx.insert(schema.payments).values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        locationId: data.locationId,
        orderId: data.orderId,
        paymentMethodId: data.paymentMethodId,
        methodType: (data.methodType ?? 'cash') as any,
        status: 'captured',
        amountMinor: data.amountMinor,
        tipMinor: data.tipMinor ?? 0,
        currency: data.currency ?? order.currency ?? 'RSD',
        reference: data.reference,
        employeeId: data.employeeId,
        cashSessionId: data.cashSessionId,
        capturedAt: now,
        createdAt: now,
        updatedAt: now,
      }).returning();

      if (data.allocations?.length) {
        await tx.insert(schema.paymentAllocations).values(data.allocations.map((allocation) => ({
          id: crypto.randomUUID(),
          paymentId: payment.id,
          orderId: data.orderId,
          orderItemId: allocation.orderItemId,
          amountMinor: allocation.amountMinor,
          createdAt: now,
        })));
      } else {
        await tx.insert(schema.paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId: payment.id,
          orderId: data.orderId,
          amountMinor: data.amountMinor,
          createdAt: now,
        });
      }

      if (data.cashSessionId && (data.methodType ?? 'cash') === 'cash') {
        await this.createCashMovement({
          cashSessionId: data.cashSessionId,
          type: 'sale',
          amountMinor: data.amountMinor,
          paymentId: payment.id,
          employeeId: data.employeeId,
          note: 'Gotovinska uplata za narudžbu',
        }, tx);
      }

      await this.applyPaidToOrder(data.orderId, data.amountMinor, data.tipMinor ?? 0, tx);

      return payment.id;
    });

    return this.findPayment(paymentId);
  }
```

- [ ] **Step 5: Run the test from Step 1 again — expect it to now pass**

Run: `cd apps/cloud-api && npx jest modules/payments/payment.service.spec.ts`
Expected: PASS — the forced failure now rolls back the payment insert.

- [ ] **Step 6: Run the full test suite**

Run: `cd apps/cloud-api && npx tsc --noEmit && npx jest`
Expected: all pass — no other caller of `ensureOrder`/`ensureCashSession`/
`createCashMovement`/`applyPaidToOrder` is affected since the new parameter is optional.

- [ ] **Step 7: Commit**

```bash
git add apps/cloud-api/src/modules/payments
git commit -m "fix(payments): wrap capturePayment in a single DB transaction (was 4+ independent writes with no rollback boundary)"
```

---

### Task 8: Idempotency store + interceptor

**Files:**

- Modify: `apps/cloud-api/src/database/schema/index.ts`
- Create: migration via `drizzle-kit generate`
- Create: `apps/cloud-api/src/common/idempotency/idempotency.service.ts`
- Create: `apps/cloud-api/src/common/idempotency/idempotency.interceptor.ts`
- Create: `apps/cloud-api/src/common/idempotency/idempotency.decorator.ts`
- Create: `apps/cloud-api/src/common/idempotency/idempotency.service.spec.ts`
- Create: `apps/cloud-api/src/common/idempotency/idempotency.module.ts`
- Modify: `apps/cloud-api/src/app.module.ts`
- Modify: `apps/cloud-api/src/modules/orders/order.controller.ts` (order create, send-to-kitchen)
- Modify: `apps/cloud-api/src/modules/payments/payment.controller.ts` (capturePayment, closeCashSession)

- [ ] **Step 1: Add the `idempotency_keys` table**

In `apps/cloud-api/src/database/schema/index.ts`, add near the other operational tables:

```typescript
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),
    commandType: varchar('command_type', { length: 100 }).notNull(),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantKeyIdx: uniqueIndex('idempotency_keys_tenant_key_idx').on(
      table.tenantId,
      table.idempotencyKey
    ),
  })
);
```

(Match the exact import names for `integer`/`jsonb`/`uniqueIndex`/etc. already used
elsewhere in this file — they're already imported at the top of `schema/index.ts`.)

Generate the migration: Run: `cd apps/cloud-api && pnpm db:generate`

- [ ] **Step 2: Write the failing tests for `IdempotencyService`**

```typescript
// apps/cloud-api/src/common/idempotency/idempotency.service.spec.ts
import { IdempotencyService } from './idempotency.service';

describe('IdempotencyService', () => {
  // Use the same DB test harness established in Task 7 Step 1 for
  // PaymentService — this needs a real transactional test DB to prove
  // the unique-constraint-based dedup actually works.

  it('returns null (proceed) on first use of a key', async () => {
    /* ... */
  });
  it('returns the cached response on a repeat request with the same hash', async () => {
    /* ... */
  });
  it('throws a conflict when the same key is reused with a different request hash', async () => {
    /* ... */
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd apps/cloud-api && npx jest common/idempotency`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement `IdempotencyService`**

```typescript
// apps/cloud-api/src/common/idempotency/idempotency.service.ts
import { ConflictException, Injectable, Inject } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { and, eq } from 'drizzle-orm';

export interface IdempotencyCheckResult {
  cached: { status: number; body: unknown } | null;
}

@Injectable()
export class IdempotencyService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  hashRequestBody(body: unknown): string {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(body ?? {}))
      .digest('hex');
  }

  async checkAndReserve(
    tenantId: string,
    idempotencyKey: string,
    commandType: string,
    requestHash: string
  ): Promise<IdempotencyCheckResult> {
    const [existing] = await this.db
      .select()
      .from(schema.idempotencyKeys)
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)
        )
      )
      .limit(1);

    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ConflictException('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
      }
      if (existing.responseStatus !== null) {
        return { cached: { status: existing.responseStatus, body: existing.responseBody } };
      }
      // Reserved but not yet completed (e.g. concurrent in-flight request) — treat as not-yet-cached.
      return { cached: null };
    }

    await this.db.insert(schema.idempotencyKeys).values({
      id: crypto.randomUUID(),
      tenantId,
      idempotencyKey,
      commandType,
      requestHash,
      createdAt: new Date(),
    });
    return { cached: null };
  }

  async storeResponse(
    tenantId: string,
    idempotencyKey: string,
    status: number,
    body: unknown
  ): Promise<void> {
    await this.db
      .update(schema.idempotencyKeys)
      .set({ responseStatus: status, responseBody: body })
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)
        )
      );
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd apps/cloud-api && npx jest common/idempotency/idempotency.service.spec.ts`
Expected: PASS, all 3 tests.

- [ ] **Step 6: Implement the `@Idempotent()` decorator and interceptor**

```typescript
// apps/cloud-api/src/common/idempotency/idempotency.decorator.ts
import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'idempotent';
export const IDEMPOTENT_COMMAND_TYPE_KEY = 'idempotentCommandType';

export const Idempotent = (commandType: string) => (target: any, key?: any, descriptor?: any) => {
  SetMetadata(IDEMPOTENT_KEY, true)(target, key, descriptor);
  SetMetadata(IDEMPOTENT_COMMAND_TYPE_KEY, commandType)(target, key, descriptor);
  return descriptor;
};
```

```typescript
// apps/cloud-api/src/common/idempotency/idempotency.interceptor.ts
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  BadRequestException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from, of } from 'rxjs';
import { switchMap, tap } from 'rxjs/operators';
import { IdempotencyService } from './idempotency.service';
import { IDEMPOTENT_KEY, IDEMPOTENT_COMMAND_TYPE_KEY } from './idempotency.decorator';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly idempotencyService: IdempotencyService
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const isIdempotent = this.reflector.get<boolean>(IDEMPOTENT_KEY, context.getHandler());
    if (!isIdempotent) return next.handle();

    const commandType = this.reflector.get<string>(
      IDEMPOTENT_COMMAND_TYPE_KEY,
      context.getHandler()
    );
    const request = context.switchToHttp().getRequest();
    const idempotencyKey = request.headers['idempotency-key'];
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required for this operation');
    }

    const tenantId = request.tenantId;
    const requestHash = this.idempotencyService.hashRequestBody(request.body);

    return from(
      this.idempotencyService.checkAndReserve(tenantId, idempotencyKey, commandType, requestHash)
    ).pipe(
      switchMap((result) => {
        if (result.cached) {
          return of(result.cached.body);
        }
        return next.handle().pipe(
          tap((responseBody) => {
            void this.idempotencyService.storeResponse(tenantId, idempotencyKey, 200, responseBody);
          })
        );
      })
    );
  }
}
```

```typescript
// apps/cloud-api/src/common/idempotency/idempotency.module.ts
import { Module } from '@nestjs/common';
import { IdempotencyService } from './idempotency.service';
import { IdempotencyInterceptor } from './idempotency.interceptor';

@Module({
  providers: [IdempotencyService, IdempotencyInterceptor],
  exports: [IdempotencyService, IdempotencyInterceptor],
})
export class IdempotencyModule {}
```

- [ ] **Step 7: Register globally in `app.module.ts`**

```typescript
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdempotencyModule } from './common/idempotency/idempotency.module';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor';
// ... existing imports

  imports: [
    // ... existing imports
    IdempotencyModule,
  ],
  providers: [
    // ... existing providers
    {
      provide: APP_INTERCEPTOR,
      useClass: IdempotencyInterceptor,
    },
  ],
```

(The interceptor is a global no-op for any route without `@Idempotent(...)` metadata, same
no-op-by-default pattern as `PermissionGuard`.)

- [ ] **Step 8: Apply `@Idempotent()` to the mandatory routes**

In `order.controller.ts`:

```typescript
  @Post()
  @RequirePermission('orders.create')
  @Idempotent('order.create')
  async create(@Body() data: CreateOrderDto) {
```

```typescript
  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.send')
  @Idempotent('order.send')
  async sendToKitchen(...)
```

In `payment.controller.ts`:

```typescript
  @Post()
  @RequirePermission('payments.create')
  @Idempotent('payment.capture')
  async capturePayment(@Body() data: CapturePaymentDto) {
```

```typescript
  @Post('cash-sessions/:id/close')
  @RequirePermission('cash_shifts.close')
  @Idempotent('cash_shift.close')
  async closeCashSession(...)
```

- [ ] **Step 9: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 10: Add e2e tests proving idempotent replay**

Add a test in `order.e2e-spec.ts` (or wherever order e2e coverage lives) sending the same
`POST /orders` request twice with the same `Idempotency-Key` header and the same body,
asserting exactly one order row was created (query the count) and both responses are
identical. Add a second test sending the same key with a _different_ body, asserting a 409.
Repeat the same two-test pattern for `POST /payments` (capturePayment) in its e2e spec.

- [ ] **Step 11: Run the full suite**

Run: `cd apps/cloud-api && npx jest`
Expected: all pass.

- [ ] **Step 12: Commit**

```bash
git add apps/cloud-api/src/database/schema/index.ts apps/cloud-api/src/database/migrations apps/cloud-api/src/common/idempotency apps/cloud-api/src/app.module.ts apps/cloud-api/src/modules/orders apps/cloud-api/src/modules/payments apps/cloud-api/test
git commit -m "feat(idempotency): add idempotency_keys table + interceptor, apply to order create/send and payment capture/cash-shift close"
```

---

### Task 9: Wire `expectedRevision` through the order API

**Files:**

- Modify: `apps/cloud-api/src/modules/orders/order.dto.ts`
- Modify: `apps/cloud-api/src/modules/orders/order.controller.ts`
- Modify/create: `apps/cloud-api/src/modules/orders/order.controller.spec.ts` or extend the e2e spec

**Context:** `order.service.ts` already implements optimistic concurrency via
`expectedRevision` on every mutating method (`addItem`, `sendItemsToKitchen`,
`changeStatus`, `voidItem`, `setTip`) and already throws `ConflictException` (NestJS maps
this to HTTP 409 automatically) via the existing `assertNotStale` — no service or error-
handling changes needed, only DTO fields and controller pass-through.

- [ ] **Step 1: Add `expectedRevision` to the relevant DTOs**

In `apps/cloud-api/src/modules/orders/order.dto.ts`, add the same optional field to
`AddOrderItemDto`, `SendToKitchenDto`, `ChangeOrderStatusDto`, `VoidOrderItemDto`,
`SetTipDto` (and `CancelOrderDto`/`CloseOrderDto`, which proxy to `changeStatus`):

```typescript
  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
```

(Add this exact block to each of the 7 DTO classes listed above, right before their closing
brace.)

- [ ] **Step 2: Pass it through in `order.controller.ts`**

```typescript
  @Post(':id/items')
  @RequirePermission('orders.add_item')
  async addItem(@Param('id') id: string, @Body() body: AddOrderItemDto) {
    const { employeeId, expectedRevision, ...item } = body;
    return this.orderService.addItem(id, item, employeeId, expectedRevision);
  }

  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.send')
  @Idempotent('order.send')
  async sendToKitchen(@Param('id') id: string, @Body() body: SendToKitchenDto) {
    return this.orderService.sendItemsToKitchen(id, body.itemIds, body.employeeId, body.expectedRevision);
  }

  @Patch(':id/status')
  @RequirePermission('orders.send')
  async changeStatus(@Param('id') id: string, @Body() body: ChangeOrderStatusDto) {
    return this.orderService.changeStatus(id, body.status, body.employeeId, body.note, body.expectedRevision);
  }

  @Patch(':id/items/:itemId/void')
  @RequirePermission('orders.cancel_sent_item')
  async voidItem(@Param('id') id: string, @Param('itemId') itemId: string, @Body() body: VoidOrderItemDto) {
    return this.orderService.voidItem(id, itemId, body.reason, body.employeeId, body.expectedRevision);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.cancel_order')
  async cancel(@Param('id') id: string, @Body() body: CancelOrderDto) {
    return this.orderService.cancelOrder(id, body.employeeId, body.reason, body.expectedRevision);
  }

  @Post(':id/close')
  @RequirePermission('orders.send')
  async close(@Param('id') id: string, @Body() body: CloseOrderDto) {
    return this.orderService.closeOrder(id, body.employeeId, body.expectedRevision);
  }

  @Patch(':id/tip')
  @RequirePermission('orders.add_item')
  async setTip(@Param('id') id: string, @Body() body: SetTipDto) {
    return this.orderService.setTip(id, body.tipMinor, body.expectedRevision);
  }
```

(`@RequirePermission`/`@Idempotent` decorators shown above already exist from Tasks 5/8 —
this step is only adding the `expectedRevision`/`body.expectedRevision` plumbing to each
method; don't duplicate the decorators if this file already has them from earlier tasks.)

- [ ] **Step 3: Verify**

Run: `cd apps/cloud-api && npx tsc --noEmit`
Expected: clean — `order.service.ts` methods already accept `expectedRevision` as their last
parameter, so no service-layer signature mismatch.

- [ ] **Step 4: Add an e2e test proving the conflict is reachable via the API**

Add to the order e2e spec: create an order, add an item (revision becomes 2), then send two
concurrent `PATCH :id/tip` requests both with `expectedRevision: 1` (the stale value) —
assert the first succeeds (200) and the second returns 409. Alternatively (simpler,
deterministic): call `setTip` once successfully, note the new revision, then call it again
passing the _old_ `expectedRevision` and assert 409.

- [ ] **Step 5: Run the full suite**

Run: `cd apps/cloud-api && npx jest`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/cloud-api/src/modules/orders
git commit -m "feat(orders): wire expectedRevision through the API so optimistic concurrency is reachable, add 409 conflict e2e proof"
```

---

### Task 10: Final verification

**Files:** none (verification only)

- [ ] **Step 1: Full typecheck**

Run: `cd apps/cloud-api && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 2: Full test suite**

Run: `cd apps/cloud-api && npx jest --coverage`
Expected: all pass. Review coverage for the new files from this plan
(`password-hasher.service.ts`, `auth-token.service.ts`, `jwt-auth.guard.ts`,
`idempotency.service.ts`) — each should be well above the codebase's general coverage
baseline given they're fully unit-tested per their tasks above.

- [ ] **Step 3: Full workspace typecheck (regression check)**

Run: `cd "D:\Claude\Ugostiteljski POS\repo" && pnpm -w typecheck`
Expected: all 20 workspace members still pass (this plan only touches `cloud-api`, but
confirm no cross-package regression, e.g. if any other app imports cloud-api types).

- [ ] **Step 4: Manual smoke test of the full guard chain**

Start the app locally (`cd apps/cloud-api && pnpm start:dev`, against a local/test Postgres)
and manually verify with curl/httpie:

1. `POST /employees/verify-pin` with a valid seeded PIN returns an `accessToken`.
2. A request to a protected route (e.g. `GET /orders`) without `Authorization` returns 401.
3. The same request with the token from step 1 succeeds (assuming the seeded employee has
   the `orders.create`/relevant permission — adjust the test route to one their role allows).
4. `POST /orders` (create) without an `Idempotency-Key` header returns 400.
5. `POST /orders` twice with the same `Idempotency-Key` and body creates exactly one order.

Document the actual results in the commit message for this task (not a placeholder — record
what was actually observed).

- [ ] **Step 5: Record completion in the spec doc**

Append a `## Implementation Result` section to
`docs/superpowers/specs/2026-08-17-auth-rbac-subscription-payment-design.md` summarizing:
final test/typecheck status, the manual smoke-test results from Step 4, and any deviations
from the original design discovered during implementation (e.g. if the permission-key
mapping in Task 5 needed adjustment, or if any existing e2e spec required more extensive
rework than "mechanical" to accommodate auth).

- [ ] **Step 6: Final commit**

```bash
git add docs/superpowers/specs/2026-08-17-auth-rbac-subscription-payment-design.md
git commit -m "docs: record auth/RBAC/subscription/payment-correctness implementation result"
```
