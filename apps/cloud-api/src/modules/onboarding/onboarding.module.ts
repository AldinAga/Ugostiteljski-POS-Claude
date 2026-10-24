import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { LocateController } from './locate.controller';
import { LocateService } from './locate.service';
import { OnboardingController } from './onboarding.controller';
import { FirstRunStepsService } from './first-run-steps.service';
import { OnboardingService } from './onboarding.service';

// The service is exported because later steps claim from other modules (for example the device
// heartbeat claims `connect`) and must do it through the same claim, not a second implementation.
@Module({
  // EmployeeService for the owner-PIN step, AuditService for its attributed "PIN set" row.
  imports: [AuthModule, AuditModule],
  controllers: [OnboardingController, LocateController],
  providers: [OnboardingService, FirstRunStepsService, LocateService],
  exports: [OnboardingService],
})
export class OnboardingModule {}
