import { Module, forwardRef } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { PlatformController } from './platform.controller';
import { CentralPlatformController } from './central-platform.controller';
import { TenantPlatformController } from './tenant-platform.controller';
import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';
import { TurnstileSecretEncryptionService } from './turnstile-secret-encryption.service';

@Module({
  imports: [forwardRef(() => CentralAuthModule)],
  controllers: [PlatformController, CentralPlatformController, TenantPlatformController],
  providers: [PlatformService, TurnstileService, TurnstileSecretEncryptionService],
  // TurnstileService is consumed by AuthModule/CentralAuthModule's own login controllers to
  // enforce the bot-check when configured -- see those modules' imports.
  exports: [TurnstileService],
})
export class PlatformModule {}
