import { Module } from '@nestjs/common';
import { GuestRequestsService } from './guest-requests.service';
import { GuestRequestsEventsService } from './guest-requests-events.service';
import { GuestRequestsGuestController } from './guest-requests-guest.controller';
import { GuestRequestsStaffController } from './guest-requests-staff.controller';

// Imports nothing: KdsModule imports THIS module for the events service, so the
// dependency runs one way only.
@Module({
  controllers: [GuestRequestsGuestController, GuestRequestsStaffController],
  providers: [GuestRequestsService, GuestRequestsEventsService],
  exports: [GuestRequestsEventsService],
})
export class GuestRequestsModule {}
