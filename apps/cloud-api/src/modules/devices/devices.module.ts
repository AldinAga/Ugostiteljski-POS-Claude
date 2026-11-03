import { Module } from '@nestjs/common';
import { DeviceService } from './device.service';
import { DeviceController } from './device.controller';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { ParentLinkModule } from '../parent-link/parent-link.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { AuditModule } from '../audit/audit.module';
import { GatewayClaimService } from './gateway-claim.service';
import { DeviceCredentialAuthGuard } from './device-credential-auth.guard';

/**
 * ParentLinkModule supplies ParentLinkClient: redeeming a site_gateway pairing code also asks
 * Centralni admin for the gateway's installation activation code (phase 2, Task 10). The client
 * is null when the link is not configured, and the redeem then says so instead of failing.
 *
 * OnboardingModule supplies OnboardingService: the first terminal heartbeat after a code was
 * claimed finishes the 'connect' step. OnboardingModule does not import this module (checked), so
 * there is no cycle.
 */
@Module({
  imports: [ParentLinkModule, OnboardingModule, AuditModule],
  providers: [DeviceService, GatewayClaimService, Ed25519Service, DeviceCredentialAuthGuard],
  controllers: [DeviceController],
  exports: [DeviceService],
})
export class DevicesModule {}
