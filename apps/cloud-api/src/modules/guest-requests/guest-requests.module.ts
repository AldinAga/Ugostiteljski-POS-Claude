import { Module } from '@nestjs/common';
import { GuestRequestsService } from './guest-requests.service';
import { GuestRequestsEventsService } from './guest-requests-events.service';
import { GuestRequestsGuestController } from './guest-requests-guest.controller';
import { GuestRequestsStaffController } from './guest-requests-staff.controller';
import { GuestRequestThrottleGuard } from './guest-request-throttle.guard';
import { NotificationsModule } from '../notifications/notifications.module';

// Imports only NotificationsModule (which imports nothing of ours): KdsModule imports THIS module for the events service, so the dependency still runs one way.
@Module({
  imports: [NotificationsModule],
  controllers: [GuestRequestsGuestController, GuestRequestsStaffController],
  providers: [GuestRequestsService, GuestRequestsEventsService, GuestRequestThrottleGuard],
  exports: [GuestRequestsEventsService],
})
export class GuestRequestsModule {}
