import { Module } from '@nestjs/common';
import { DeviceService } from './device.service';
import { DeviceController } from './device.controller';
import { Ed25519Service } from '../../common/crypto/ed25519.service';

@Module({
  providers: [DeviceService, Ed25519Service],
  controllers: [DeviceController],
  exports: [DeviceService],
})
export class DevicesModule {}
