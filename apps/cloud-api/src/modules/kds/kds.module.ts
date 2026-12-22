import { Module } from '@nestjs/common';
import { KdsController } from './kds.controller';
import { KdsService } from './kds.service';
import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { GuestRequestsModule } from '../guest-requests/guest-requests.module';
import { LicenceModule } from '../licence/licence.module';

// NotificationsModule only imports ConfigModule — it does not import
// KdsModule/AuthModule (directly or transitively) — so this is a plain DAG
// edge, not a cycle; no forwardRef() needed (same reasoning as
// InventoryModule's identical import).
@Module({
  imports: [AuthModule, NotificationsModule, GuestRequestsModule, LicenceModule],
  controllers: [KdsController],
  providers: [KdsService, KdsGateway, KdsEventsService],
  exports: [KdsService, KdsEventsService],
})
export class KdsModule {}
