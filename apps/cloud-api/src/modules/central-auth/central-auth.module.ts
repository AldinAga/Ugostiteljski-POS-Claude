import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { CentralAuthController } from './central-auth.controller';
import { CentralAuthService } from './central-auth.service';
import { CentralAuthGuard } from './central-auth.guard';
import { CentralAuthTotpService } from './central-auth-totp.service';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { MfaEncryptionService } from '../../common/security/mfa-encryption.service';

@Module({
  imports: [
    // A SEPARATE JwtModule registration from AuthModule's — this creates its own
    // module-scoped JwtService bound to CENTRAL_JWT_SECRET, so central-admin tokens and
    // tenant-employee tokens are signed with different secrets and can never be replayed
    // against each other's routes even if both guards were (incorrectly) applied together.
    JwtModule.register({
      secret: process.env.CENTRAL_JWT_SECRET ?? 'dev-only-insecure-central-secret-change-in-production',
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
