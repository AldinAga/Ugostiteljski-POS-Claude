import { Module } from '@nestjs/common';
import { DeviceService } from './device.service';
import { DeviceController } from './device.controller';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { ParentLinkModule } from '../parent-link/parent-link.module';

/**
 * ParentLinkModule supplies ParentLinkClient: redeeming a site_gateway pairing code also asks
 * Centralni admin for the gateway's installation activation code (phase 2, Task 10). The client
 * is null when the link is not configured, and the redeem then says so instead of failing.
 */
@Module({
  imports: [ParentLinkModule],
  providers: [DeviceService, Ed25519Service],
  controllers: [DeviceController],
  exports: [DeviceService],
})
export class DevicesModule {}
