import { Module } from '@nestjs/common';
import { KdsController } from './kds.controller';
import { KdsService } from './kds.service';
import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule],
  controllers: [KdsController],
  providers: [KdsService, KdsGateway, KdsEventsService],
  exports: [KdsService, KdsEventsService],
})
export class KdsModule {}
