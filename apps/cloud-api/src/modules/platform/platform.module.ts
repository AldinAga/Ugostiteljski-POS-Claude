import { Module } from '@nestjs/common';
import { PlatformController } from './platform.controller';
import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';

// Public, read-only login-screen configuration (Turnstile keys and background), both from the
// environment. TurnstileService is exported for AuthModule's login controllers.
@Module({
  controllers: [PlatformController],
  providers: [PlatformService, TurnstileService],
  exports: [TurnstileService],
})
export class PlatformModule {}
