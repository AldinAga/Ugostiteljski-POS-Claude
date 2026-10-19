import { Module } from '@nestjs/common';
import { OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';

// The service is exported because later steps claim from other modules (for example the device
// heartbeat claims `connect`) and must do it through the same claim, not a second implementation.
@Module({
  controllers: [OnboardingController],
  providers: [OnboardingService],
  exports: [OnboardingService],
})
export class OnboardingModule {}
