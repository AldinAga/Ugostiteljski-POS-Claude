import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { OwnerActivationController } from './owner-activation.controller';
import { OwnerActivationService } from './owner-activation.service';
import { ParentLinkModule } from '../parent-link/parent-link.module';
import { RoleService } from './role.service';
import { PermissionService } from './permission.service';
import { EmployeeService } from './employee.service';
import { RbacService } from './rbac.service';
import { PinAttemptLimiter } from './pin-attempt-limiter';
import { ApprovalController } from './approval.controller';
import { RoleController } from './role.controller';
import { EmployeeController } from './employee.controller';
import { McpKeyService } from './mcp-key.service';
import { SessionFreshnessService } from './session-freshness.service';
import { McpKeyController } from './mcp-key.controller';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { AuthTokenService } from './auth-token.service';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { WS_TICKET_REDIS, WsTicketStore } from './ws-ticket.store';
import { SessionAuthModule } from '../../common/auth';
import { PlatformModule } from '../platform/platform.module';
import { LoginDiscoveryController } from './login-discovery.controller';
import { LoginDiscoveryService } from './login-discovery.service';
import { EmployeeAssertionService } from './employee-assertion.service';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { AuditModule } from '../audit/audit.module';
import { PIN_LOOKUP_KEY, requirePinLookupKey } from '../../common/auth/pin-lookup';

// Fail closed in production: unlike dev/test/staging, there is no acceptable fallback
// here — the dev secret below is checked into source control, so signing/verifying
// tenant-employee JWTs with it in production would let anyone with repo access forge a
// token for ANY tenant/employee and gain POS, KDS, admin-web and owner-mobile API access.
// Runs at module import time (not inside a class) since JwtModule.register() below is a
// static config object evaluated once, not a factory — and it deliberately runs BEFORE
// ConfigModule's validate() ever sees the environment.
if (
  !process.env.JWT_SECRET &&
  (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production')
) {
  throw new Error(
    'JWT_SECRET must be set in production (APP_ENV=production or NODE_ENV=production) — refusing to start ' +
      'with the source-visible dev fallback secret, which would let anyone with repo access forge tenant-employee tokens.'
  );
}

@Module({
  imports: [
    ConfigModule,
    SessionAuthModule,
    PlatformModule,
    // AuditService, for the attributed "PIN set" row of PUT /employees/:id/pin.
    AuditModule,
    // ParentLinkClient, for verifying owner invites at Centralni admin.
    ParentLinkModule,
    // NOTE: JWT_SECRET is required in any real deployment. The fallback below is
    // acceptable for local dev/test/staging only (production is refused above),
    // matching this codebase's existing env-var-with-dev-fallback convention
    // (see src/config/).
    JwtModule.register({
      secret: process.env.JWT_SECRET ?? 'dev-only-insecure-default-secret-change-in-production',
      signOptions: { expiresIn: (process.env.JWT_ACCESS_TTL_SECONDS ?? '900s') as any },
    }),
  ],
  providers: [
    AuthController,
    RoleService,
    PermissionService,
    {
      // The config schema already refuses to boot without the key (required, 32+ characters, no
      // default). The env fallback and the re-check here serve the specs that assemble this module
      // with a hand-built ConfigModule instead of parseConfig: with no key they still fail loudly.
      provide: PIN_LOOKUP_KEY,
      useFactory: (configService: ConfigService) =>
        requirePinLookupKey({
          PIN_LOOKUP_KEY: configService.get<string>('pinLookup.key') ?? process.env.PIN_LOOKUP_KEY,
        }),
      inject: [ConfigService],
    },
    EmployeeService,
    RbacService,
    // One limiter for the process, shared by verify-pin and verify-manager-pin so a terminal has
    // ONE failure count. In-process memory by design; see pin-attempt-limiter.ts.
    { provide: PinAttemptLimiter, useFactory: () => new PinAttemptLimiter() },
    PermissionGuard,
    PasswordHasherService,
    {
      provide: WS_TICKET_REDIS,
      useFactory: (configService: ConfigService) => {
        const url = configService.get<string>('redis.url') || process.env.REDIS_URL;
        if (!url) return null;
        const client = new Redis(url, {
          lazyConnect: true,
          connectTimeout: 2_000,
          maxRetriesPerRequest: 0,
          retryStrategy: () => null,
        });
        // ioredis emits `error`; installing a listener prevents an unavailable
        // Redis from becoming an unhandled EventEmitter error. Operations still
        // reject and WsTicketStore applies the environment-specific policy.
        client.on('error', () => undefined);
        return client;
      },
      inject: [ConfigService],
    },
    WsTicketStore,
    AuthTokenService,
    LoginDiscoveryService,
    // Stateless Ed25519 wrapper (also provided by SubscriptionModule); signs gateway assertions.
    Ed25519Service,
    EmployeeAssertionService,
    OwnerActivationService,
    McpKeyService,
    SessionFreshnessService,
  ],
  controllers: [
    McpKeyController,
    AuthController,
    OwnerActivationController,
    LoginDiscoveryController,
    RoleController,
    EmployeeController,
    ApprovalController,
  ],
  exports: [
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
    AuthTokenService,
    McpKeyService,
    SessionFreshnessService,
    WsTicketStore,
    // SyncService verifies the assertion carried back in offline void events.
    EmployeeAssertionService,
  ],
})
export class AuthModule {}
