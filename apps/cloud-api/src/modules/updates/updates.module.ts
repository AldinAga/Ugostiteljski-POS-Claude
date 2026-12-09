import { Module } from '@nestjs/common';
import { GatewayUpdatesController } from './gateway-updates.controller';
import { GatewayUpdatesService } from './gateway-updates.service';

@Module({
  controllers: [GatewayUpdatesController],
  providers: [GatewayUpdatesService],
})
export class UpdatesModule {}
