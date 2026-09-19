import { Module, forwardRef } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { CentralAuthController } from './central-auth.controller';
import { CentralAuthService } from './central-auth.service';
import { CentralAuthGuard } from './central-auth.guard';
import { CentralAuthTotpService } from './central-auth-totp.service';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { MfaEncryptionService } from '../../common/security/mfa-encryption.service';
import { SessionAuthModule } from '../../common/auth';
import { PlatformModule } from '../platform/platform.module';

// Fail closed in production: unlike dev/test/staging, there is no acceptable fallback
// here — the dev secret below is checked into source control, so signing/verifying
// central-admin JWTs with it in production would let anyone with repo access forge a
// `{ centralAdminId, scope: 'central_admin' }` token and gain full central-admin API
// access. Mirrors MfaEncryptionService's APP_ENV=production fail-fast. Runs at module
// import time (not inside a class) since JwtModule.register() below is a static config
// object evaluated once, not a factory.
if (!process.env.CENTRAL_JWT_SECRET && process.env.APP_ENV === 'production') {
  throw new Error(
    'CENTRAL_JWT_SECRET must be set in production (APP_ENV=production) — refusing to start ' +
      'with the source-visible dev fallback secret, which would let anyone with repo access forge central-admin tokens.'
  );
}

@Module({
  imports: [
    SessionAuthModule,
    // forwardRef: PlatformModule imports CentralAuthModule (for CentralAuthGuard, used by
    // CentralPlatformController) while this module needs PlatformModule's TurnstileService
    // for the login route -- a genuine circular dependency between the two, resolved the
    // standard Nest way rather than restructuring either module's real responsibilities.
    forwardRef(() => PlatformModule),
    // A SEPARATE JwtModule registration from AuthModule's — this creates its own
    // module-scoped JwtService bound to CENTRAL_JWT_SECRET, so central-admin tokens and
    // tenant-employee tokens are signed with different secrets and can never be replayed
    // against each other's routes even if both guards were (incorrectly) applied together.
    JwtModule.register({
      secret:
        process.env.CENTRAL_JWT_SECRET ?? 'dev-only-insecure-central-secret-change-in-production',
      signOptions: { expiresIn: (process.env.CENTRAL_JWT_TTL_SECONDS ?? '3600s') as any },
    }),
  ],
  controllers: [CentralAuthController],
  providers: [
    CentralAuthService,
    CentralAuthGuard,
    PasswordHasherService,
    MfaEncryptionService,
    CentralAuthTotpService,
  ],
  exports: [CentralAuthService, CentralAuthGuard],
})
export class CentralAuthModule {}
